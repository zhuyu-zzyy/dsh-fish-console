"use strict";

// The monitor and settings are also available on databases without the emotions page.
async function readConsoleHealth() {
  const link = document.getElementById("emotionLink");
  try {
    const response = await fetch("/health", {cache:"no-store"});
    if (!response.ok) throw Error("无法读取服务状态");
    const health = await response.json();
    link.hidden = !["0011_emotion_console", "0012_emotion_dialogue", "0013_companion_topics", "0014_companion_routing", "0015_companion_cognition"].includes(health.schema_revision);
    return health;
  } finally {
    link.removeAttribute("data-pending");
  }
}

// Cookies on 127.0.0.1 are shared across ports. Pair management access with an
// origin-scoped browser identifier. The identifier alone authorizes no requests.
let browserIdPromise;
function browserId() {
  if (browserIdPromise) return browserIdPromise;
  browserIdPromise = new Promise((resolve, reject) => {
    const opening = indexedDB.open("fish-console", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("browser");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const tx = db.transaction("browser", "readwrite");
      const store = tx.objectStore("browser");
      const saved = store.get("id");
      let id;
      saved.onsuccess = () => {
        id = saved.result;
        if (!id) {
          id = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join("");
          store.put(id, "id");
        }
      };
      tx.oncomplete = () => { db.close(); resolve(id); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }).catch(() => { browserIdPromise = null; return ""; });
  return browserIdPromise;
}

async function browserFetch(path, options = {}) {
  const url = new URL(path, location.href);
  if (url.origin !== location.origin) throw Error("本机控制台地址无效");
  const headers = new Headers(options.headers);
  const id = await browserId();
  if (id) headers.set("X-Fish-Browser", id);
  return fetch(url, {...options, headers, credentials:"same-origin", redirect:"error"});
}
