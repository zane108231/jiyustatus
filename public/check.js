setTimeout(function () {
  var r = document.getElementById("root");
  if (!r || r.childNodes.length) return;
  var d = document.createElement("div");
  d.style.cssText = "padding:40px 24px;color:#e8ddd6;font:16px/1.5 system-ui,sans-serif;text-align:center";
  d.appendChild(document.createTextNode("this page didn't load. try updating your browser or reloading, or tell us at discord.gg/vyl"));
  document.body.appendChild(d);
}, 7000);
