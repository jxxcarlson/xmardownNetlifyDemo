// Real files in the browser (Chrome, Edge): the File System Access API.
// Elsewhere (Safari, Firefox, and the desktop app, which has desktop.js) this
// does nothing, and the web app opens with the file picker and saves by
// downloading.
//
// It answers the same `desktopRequest` ops as desktop.js, on the same
// `desktopResponse` port (see Main.desktopEventDecoder), for the ops the
// browser can do:
//
//   open                                 -> opened  { path, name, folder: "", folderName: "", content }
//   openRecent { path }                  -> opened (or error, and the file is dropped)
//   save    { path, content, token, auto? } -> saved { path, token }
//   saveAs  { name, content, token }     -> savedAs { path, name, ..., token }
//   new     { name }                     -> created { path, name, ... }
//   any                                  -> error { message } | cancelled
//
// A browser file has no path. Each file gets an id, "browser:<n>", used as its
// `path`; its handle is kept in IndexedDB under that id, so it can be
// reopened after the page is reloaded. The last 15 files (most recent first)
// are kept in localStorage and sent to Elm as recent { files: [{ path, name,
// title? }] } for the Recent menu.
//
// Permission: the browser asks the user before the page may read or write a
// file again after a reload. It can only ask during a click, so Open, Recent
// and Save ask; an auto-save (`auto`) without permission is skipped (the
// document stays marked unsaved). At startup the last file is reopened only
// if the browser still grants access without asking.

function initBrowserFiles(app) {
    if (window.__TAURI__ || !window.showOpenFilePicker) return;

    const TYPES = [{ description: "Markdown", accept: { "text/markdown": [".md", ".markdown", ".txt"] } }];
    const RECENT_FILES = "xmarkdown.browserRecentFiles";
    const MAX_RECENT = 15;

    // INDEXEDDB: id -> FileSystemFileHandle

    const dbReady = new Promise((resolve, reject) => {
        const request = indexedDB.open("xmarkdown", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("handles");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });

    async function store(mode, action) {
        const db = await dbReady;
        return new Promise((resolve, reject) => {
            const request = action(db.transaction("handles", mode).objectStore("handles"));
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    const getHandle = (id) => store("readonly", (s) => s.get(id));
    const putHandle = (id, handle) => store("readwrite", (s) => s.put(handle, id));
    const deleteHandle = (id) => store("readwrite", (s) => s.delete(id));

    // RECENT FILES: [{ path, name, title? }]

    function recentFiles() {
        try {
            const files = JSON.parse(localStorage.getItem(RECENT_FILES));
            return Array.isArray(files) ? files : [];
        } catch (e) {
            return [];
        }
    }

    // "%title The Poem" -> "The Poem"; undefined when missing or empty.
    function titleOf(content) {
        const match = /^%title[ \t]+(.*\S)/m.exec(content || "");
        return match ? match[1].trim() : undefined;
    }

    function setRecentFiles(files) {
        try {
            localStorage.setItem(RECENT_FILES, JSON.stringify(files));
        } catch (e) {}
        app.ports.desktopResponse.send({ kind: "recent", files });
    }

    function rememberFile(id, name, content) {
        const others = recentFiles().filter((f) => f.path !== id);
        const kept = [{ path: id, name, title: titleOf(content) }, ...others];
        kept.slice(MAX_RECENT).forEach((f) => deleteHandle(f.path).catch(() => {}));
        setRecentFiles(kept.slice(0, MAX_RECENT));
    }

    function retitleFile(id, content) {
        const files = recentFiles();
        const file = files.find((f) => f.path === id);
        const title = titleOf(content);
        if (!file || file.title === title) return;
        file.title = title;
        setRecentFiles(files);
    }

    function forgetFile(id) {
        deleteHandle(id).catch(() => {});
        setRecentFiles(recentFiles().filter((f) => f.path !== id));
    }

    // HANDLES

    // The id of `handle`: that of the same file in the Recent list, if any,
    // so reopening a file doesn't list it twice; otherwise a new one.
    async function idFor(handle) {
        for (const file of recentFiles()) {
            const known = await getHandle(file.path).catch(() => undefined);
            if (known && (await known.isSameEntry(handle))) return file.path;
        }
        const id = "browser:" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        await putHandle(id, handle);
        return id;
    }

    // Ask for read-write access if needed: only possible during a click.
    async function canWrite(handle, ask) {
        const options = { mode: "readwrite" };
        if ((await handle.queryPermission(options)) === "granted") return true;
        if (!ask) return false;
        return (await handle.requestPermission(options)) === "granted";
    }

    async function write(handle, content) {
        const writable = await handle.createWritable();
        await writable.write(content);
        await writable.close();
    }

    function location(id, handle) {
        return { path: id, name: handle.name, folder: "", folderName: "" };
    }

    function reply(message) {
        app.ports.desktopResponse.send(message);
    }

    async function openHandle(handle) {
        const id = await idFor(handle);
        const content = await (await handle.getFile()).text();
        reply({ kind: "opened", ...location(id, handle), content });
        rememberFile(id, handle.name, content);
    }

    // The user closed the picker.
    const isAbort = (e) => e && e.name === "AbortError";

    const handlers = {
        async open() {
            const [handle] = await window.showOpenFilePicker({ types: TYPES, multiple: false });
            // Ask now, while the click still counts, so Save and auto-save can write.
            await canWrite(handle, true).catch(() => false);
            await openHandle(handle);
        },
        async openRecent({ path }) {
            const handle = await getHandle(path);
            if (!handle) {
                forgetFile(path);
                return reply({ kind: "error", message: "That file is no longer available." });
            }
            const writable = await canWrite(handle, true).catch(() => false);
            if (!writable && (await handle.requestPermission({ mode: "read" })) !== "granted") {
                return reply({ kind: "error", message: `Permission to open ${handle.name} was refused.` });
            }
            try {
                await openHandle(handle);
            } catch (e) {
                if (e.name !== "NotFoundError") throw e;
                forgetFile(path);
                reply({ kind: "error", message: `${handle.name} has been moved or deleted.` });
            }
        },
        async save({ path, content, token, auto }) {
            const handle = await getHandle(path);
            if (!handle) return reply({ kind: "error", message: "This file can no longer be saved; use Save As." });
            if (!(await canWrite(handle, !auto))) {
                return auto ? reply({ kind: "cancelled" }) : reply({ kind: "error", message: `Permission to save ${handle.name} was refused.` });
            }
            await write(handle, content);
            retitleFile(path, content);
            reply({ kind: "saved", path, token });
        },
        async saveAs({ name, content, token }) {
            const handle = await window.showSaveFilePicker({ suggestedName: name, types: TYPES });
            await write(handle, content);
            const id = await idFor(handle);
            reply({ kind: "savedAs", ...location(id, handle), token });
            rememberFile(id, handle.name, content);
        },
        async new({ name }) {
            const handle = await window.showSaveFilePicker({ suggestedName: name, types: TYPES });
            await write(handle, "");
            const id = await idFor(handle);
            reply({ kind: "created", ...location(id, handle) });
            rememberFile(id, handle.name, "");
        },
    };

    app.ports.desktopRequest.subscribe(async (request) => {
        const handler = handlers[request.op];
        if (!handler) return console.warn("browser-files.js: unsupported op", request);
        try {
            await handler(request);
        } catch (e) {
            reply(isAbort(e) ? { kind: "cancelled" } : { kind: "error", message: String(e.message || e) });
        }
    });

    // Send the Recent list; reopen the last file if access is still granted.
    (async () => {
        setRecentFiles(recentFiles());
        const last = recentFiles()[0];
        if (!last) return;
        try {
            const handle = await getHandle(last.path);
            if (handle && (await handle.queryPermission({ mode: "read" })) === "granted") await openHandle(handle);
        } catch (e) {
            console.warn("browser-files.js: could not reopen", last.name, e);
        }
    })();
}
