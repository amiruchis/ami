/* Ejecuta el conteo fuera del hilo principal para que la interfaz no se congele. */
importScripts('counter.js');

self.onmessage = function (e) {
  var msg = e.data;
  try {
    var res = self.ObjectCounter.countObjects(
      { data: msg.data, width: msg.width, height: msg.height },
      msg.options
    );
    self.postMessage({ job: msg.job, result: res }, [res.labels.buffer, res.mask.buffer]);
  } catch (err) {
    self.postMessage({ job: msg.job, error: String(err && err.message || err) });
  }
};
