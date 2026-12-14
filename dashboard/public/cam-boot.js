/*
 * Windup CAM, browser mode (docs/CAM_PLAN.md). Loaded by the page at /cam/x/wizard when the
 * dashboard has no windup-cam service: the CAM engine then runs in this browser tab.
 *
 * What it does:
 *   1. starts the engine (a web worker running the generator in Pyodide), served to staff
 *      from /cam/x/engine/<version>/;
 *   2. asks the engine for the wizard page and shows it in place of the loading message;
 *   3. answers the wizard's own calls. The wizard still posts its forms to /cam/x/process-job,
 *      /cam/x/process and /cam/x/part-outline; those are caught here. For a job, the form goes
 *      to the server to be turned into a complete generate request, the engine runs it on
 *      this computer, and the result goes back to the server to be stored.
 *
 * Downloads, Drive and everything else still go to the server as usual.
 */
(function () {
  "use strict";

  var boot = JSON.parse(document.getElementById("cam-boot").textContent);
  var apiBase = boot.wizard.api_base;
  var realFetch = window.fetch.bind(window);

  // ---- the engine -----------------------------------------------------------------
  var worker = new Worker(boot.engineBase + "/" + boot.worker + "?base=" + encodeURIComponent(boot.engineBase), { type: "module" });
  var pending = {};
  var seq = 0;
  var onProgress = null;
  worker.onmessage = function (e) {
    var d = e.data || {};
    if (d.progress !== undefined) {
      if (onProgress) onProgress(d.progress);
      return;
    }
    var p = pending[d.id];
    delete pending[d.id];
    if (p) p(d.result);
  };
  worker.onerror = function (e) {
    var message = "The CAM engine failed to load" + (e && e.message ? ": " + e.message : ".");
    Object.keys(pending).forEach(function (id) {
      pending[id]({ ok: false, error: message });
      delete pending[id];
    });
  };
  function engine(fn, request) {
    return new Promise(function (resolve) {
      var id = ++seq;
      pending[id] = resolve;
      worker.postMessage({ id: id, fn: fn, request: request });
    });
  }

  // ---- answering the wizard --------------------------------------------------------
  function json(body, status) {
    return new Response(JSON.stringify(body), { status: status || 200, headers: { "content-type": "application/json" } });
  }
  function failure(message, errors, status) {
    var list = errors && errors.length ? errors : [{ part_index: null, name: null, error: message }];
    return json({ success: false, error: message, details: list.map(function (e) { return e.error; }).join("\n"), part_errors: list }, status || 400);
  }

  // The form goes to the server (which reads the files and adds the team config, the maker's
  // name and the time), the engine generates here, and the server stores the result.
  function generate(kind, init) {
    return realFetch(apiBase + "/prepare/" + kind, { method: "POST", body: init.body, credentials: "same-origin" })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, j: j }; }); })
      .then(function (prep) {
        if (!prep.ok || !prep.j.success) return json(prep.j, prep.status || 400);
        return engine("generate", prep.j.request).then(function (result) {
          if (!result || !result.ok) return failure((result && result.error) || "Generation failed.", result && result.errors);
          return realFetch(apiBase + "/store-job", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            // engineVersion: the bundle this tab's engine was loaded from. The server refuses a
            // result from any but the current one (a tab left open across an engine update).
            body: JSON.stringify({ input: prep.j.input, result: result, engineVersion: boot.version }),
          });
        });
      })
      .catch(function (e) { return failure("Could not generate: " + ((e && e.message) || e), null, 502); });
  }

  function outline(init) {
    var file = init.body && init.body.get && init.body.get("file");
    if (!file || typeof file === "string") return Promise.resolve(json({ error: "No file uploaded" }, 400));
    if (!/\.dxf$/i.test(file.name)) return Promise.resolve(json({ error: "File must be a DXF" }, 400));
    return file.text().then(function (dxf) {
      return engine("part_outline", { dxf: dxf, name: file.name.replace(/\.dxf$/i, ""), config_yaml: boot.wizard.config_yaml });
    }).then(function (o) {
      if (!o || !o.ok) return json({ error: (o && o.error) || "Could not read the DXF." }, 400);
      return json({ success: true, name: o.name, width: o.width, height: o.height, outline: o.outline, holes: o.holes, inner: o.inner });
    });
  }

  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var path = "";
    try { path = new URL(url, location.href).pathname; } catch (e) { /* not ours */ }
    var method = ((init && init.method) || "GET").toUpperCase();
    if (method === "POST" && init) {
      if (path === apiBase + "/process-job") return generate("job", init);
      if (path === apiBase + "/process") return generate("process", init);
      if (path === apiBase + "/part-outline") return outline(init);
    }
    return realFetch(input, init);
  };

  // ---- start ------------------------------------------------------------------------
  var step = document.getElementById("cam-boot-step");
  onProgress = function (text) { if (step && text) step.textContent = text; };

  function fail(message) {
    var box = document.getElementById("cam-boot-status");
    if (!box) return;
    box.innerHTML = "";
    var h = document.createElement("h1"); h.textContent = "Windup CAM could not start";
    var p = document.createElement("p"); p.className = "err"; p.textContent = message;
    var hint = document.createElement("p"); hint.textContent = "Use a current desktop browser (Chrome, Edge or Firefox). If it keeps happening, tell an admin.";
    var again = document.createElement("button"); again.type = "button"; again.textContent = "Try again";
    again.onclick = function () { location.reload(); };
    box.appendChild(h); box.appendChild(p); box.appendChild(hint); box.appendChild(again);
  }

  engine("wizard", boot.wizard).then(function (out) {
    onProgress = null;
    if (!out || !out.ok || !out.html) { fail((out && out.error) || "The engine did not answer."); return; }
    // Replace this loading page with the wizard. The window, and so the engine and the
    // fetch handling above, carry over.
    document.open();
    document.write(out.html);
    document.close();
  }, function (e) { fail(String((e && e.message) || e)); });
})();
