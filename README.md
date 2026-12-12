# Standalone Cesium ocean excavation demo

This page does not use the Vue/Webpack app at runtime. CesiumJS 1.91 is loaded from the Cesium CDN; the excavation controller, shapefile parser, datasets, and textures are loaded from the adjacent local `OceanExcavation/` folder.

## Run

Browsers block ES modules and local `fetch()` requests from `file://` pages. Serve this directory over HTTP instead of double-clicking the HTML. For example, from this directory run:

```powershell
python -m http.server 8080
```

Then open `http://localhost:8080/` in a browser. Python is only a static file server; no app build or JavaScript package installation is needed. The page itself and all ocean-excavation resources are local; CesiumJS, its runtime assets, and Ion imagery require an internet connection.

The demo targets CesiumJS 1.91, matching this repository's installed Cesium version. `CESIUM_BASE_URL` points to the same CDN release so its workers and assets load correctly.

The Ion token is embedded in browser code and is visible to anyone who can access the page. Restrict it to approved origins in Cesium ion before publishing this demo.
