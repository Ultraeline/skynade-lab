"use strict";
(() => {
  const manifest = /* bundle manifest */ null;
  const packets = Object.create(null);
  const recordings = Object.create(null);
  const worlds = Object.create(null);
  let propsPromise, audioPromise, currentRequest;

  async function download(name, controller = new AbortController()) {
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const response = await fetch(manifest.files[name], { signal: controller.signal });
      if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    } finally {
      clearTimeout(timeout);
    }
  }

  function readJson(bytes) {
    return JSON.parse(pako.inflate(bytes, { to: "string" }));
  }

  function loadProps() {
    if (!propsPromise) {
      propsPromise = download("props").then(bytes => api.installProps(readJson(bytes))).catch(error => {
        propsPromise = null;
        throw error;
      });
    }
    return propsPromise;
  }

  function loadAudio() {
    if (!audioPromise) {
      audioPromise = download("audio").then(bytes => {
        Object.assign(recordings, readJson(bytes));
        api.audioReady = true;
      }).catch(error => {
        audioPromise = null;
        throw error;
      });
    }
    return audioPromise;
  }

  const hasGeometry = id => Object.hasOwn(worlds, id) || Object.hasOwn(packets, id);
  function selectScene(id) {
    if (currentRequest?.id === id) return currentRequest.promise;
    currentRequest?.controller.abort();
    currentRequest = null;
    if (hasGeometry(id) && globalThis.SkyRetailProps) return null;
    const controller = new AbortController();
    const geometry = hasGeometry(id) ? Promise.resolve() : download(id, controller).then(bytes => {
      if (manifest.baseMaps.includes(id)) worlds[id] = api.installWorld(readJson(bytes));
      else packets[id] = bytes;
    });
    const promise = Promise.all([geometry, loadProps()]).finally(() => {
      if (currentRequest?.controller === controller) {
        controller.abort();
        currentRequest = null;
      }
    });
    currentRequest = { id, controller, promise };
    return promise;
  }

  const api = { origins: manifest.origins, packets, recordings, worlds, selectScene, loadAudio, audioReady: false };
  globalThis.SkyPages = api;
})();
