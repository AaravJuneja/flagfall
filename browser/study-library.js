function openLibrary() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("flagfall-library", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("games", { keyPath: "id" });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function useLibrary(mode, operation) {
  const database = await openLibrary();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("games", mode);
      const request = operation(transaction.objectStore("games"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

export const listStudies = () => useLibrary("readonly", (store) => store.getAll());
export const saveStudy = (game) => useLibrary("readwrite", (store) => store.put(game));
export const deleteStudy = (id) => useLibrary("readwrite", (store) => store.delete(id));

export function restoreStudies(games) {
  return useLibrary("readwrite", (store) => {
    let last;
    for (const game of games) last = store.add(game);
    return last;
  });
}
