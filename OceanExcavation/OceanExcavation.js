import * as shapefileModule from "./vendor/shapefile.js";

const shapefile = globalThis.shapefile || shapefileModule;

const GLOBAL_DEPTH = 600000;
const CLOSED_SEAS = new Set([
  "Adriatic Sea",
  "Aegean Sea",
  "Baltic Sea",
  "Black Sea",
  "Caspian Sea",
  "Gulf of Bothnia",
  "Gulf of Finland",
  "Ionian Sea",
  "Mediterranean Sea",
  "Persian Gulf",
  "Red Sea",
  "Tyrrhenian Sea",
]);

/**
 * 全球海洋挖方控制器。创建实例时传入 Cesium 命名空间、Viewer 与挖方贴图，
 * 调用 setEnabled(true, "image" | "water") 开启指定模式，setEnabled(false) 关闭。
 * 可通过 options 扩展数据路径、挖方深度、海底/侧壁配色和动态水面参数。
 * 用法示例
 * const ocean = new OceanExcavation(Cesium, viewer, { floorImage: soilTexture });
 * await ocean.setEnabled(true, "water");
 * await ocean.setEnabled(true, "image"); // 切换成普通海洋挖方
 * ocean.setEnabled(false); // 清理并恢复原地球材质
 */
export default class OceanExcavation {
  constructor(Cesium, viewer, options = {}) {
    this.Cesium = Cesium;
    this.viewer = viewer;
    this.options = {
      dataPath: "./data",
      waterNormalMap: "./assets/waterNormals.jpg",
      depth: GLOBAL_DEPTH,
      floorImage: options.floorImage,
      wallImage: options.wallImage || options.floorImage,
      floorRepeat: new Cesium.Cartesian2(8, 4),
      // WallGeometry maps each coastline ring to a normalized 0–1 texture span.
      // Repeat the rock texture enough to keep it at a readable scale globally.
      wallRepeat: new Cesium.Cartesian2(30, 30),
      floorShadow: "#536c6c",
      floorHighlight: "#a8b5a8",
      wallShadow: "#3f5356",
      wallHighlight: "#869994",
      waterFrequency: 1000,
      waterAnimationSpeed: 0.01,
      waterAmplitude: 10,
      waterBaseColor:
        Cesium.Color.fromCssColorString("#0b5f91").withAlpha(0.32),
      waterBlendColor:
        Cesium.Color.fromCssColorString("#031c31").withAlpha(0.12),
      submarine: null,
      ...options,
    };
    this.primitives = [];
    this.entities = [];
    this.activeMaterial = null;
    this.previousMaterial = null;
    this.request = null;
    this.active = false;
    this.mode = null;
  }

  async setEnabled(enabled, mode = "image") {
    if (!enabled) {
      this.disable();
      return false;
    }
    if (mode !== "image" && mode !== "water") {
      throw new Error('海洋挖方模式必须为 "image" 或 "water"');
    }
    if (this.active && this.mode === mode) {
      this.disable();
      return false;
    }
    const token = {};
    this.request = token;
    this.disable();
    this.request = token;
    try {
      const { regions, worldData } = await this.loadOceanRegions();
      if (this.request !== token || this.viewer.isDestroyed()) return false;
      this.build(regions, worldData, mode);
      this.active = true;
      this.mode = mode;
      return true;
    } catch (error) {
      if (this.request === token) this.disable();
      throw error;
    }
  }

  /** 关闭模式并恢复调用前的地球材质，适合 Vue 卸载时调用。 */
  disable() {
    this.request = null;
    const { viewer } = this;
    this.primitives.forEach((item) => viewer.scene.primitives.remove(item));
    this.primitives = [];
    this.entities.forEach((item) => viewer.entities.remove(item));
    this.entities = [];
    if (this.activeMaterial) {
      viewer.scene.globe.material = this.previousMaterial;
      this.activeMaterial.destroy();
    }
    this.activeMaterial = null;
    this.previousMaterial = null;
    this.active = false;
    this.mode = null;
    viewer.scene.requestRender();
  }

  async loadOceanRegions() {
    const base = this.options.dataPath.replace(/\/$/, "");
    const names = ["shp", "dbf", "prj"];
    const responses = await Promise.all([
      ...names.map((ext) => fetch(`${base}/ocean_sea_1.${ext}`)),
      fetch(`${base}/world.json`),
    ]);
    if (responses.some((response) => !response.ok))
      throw new Error("海洋 SHP/DBF/PRJ 文件读取失败");
    const projection = (await responses[2].text())
      .replace(/^\uFEFF/, "")
      .trim();
    // WKT 写法可能是 GCS_WGS_1984、WGS 84 或 EPSG:4326。
    // 该包内置的是已确认的 WGS84 SHP；PRJ 仅作诊断，避免不同软件导出的
    // 等价 WKT 表达式阻断海洋挖方初始化。
    if (!/(?:WGS[\s_-]*(?:1984|84)|EPSG[\s:"]*4326)/i.test(projection)) {
      console.warn(
        "OceanExcavation: 未识别 .prj 坐标系标记，将按内置 WGS84 海域数据继续加载。",
        projection.slice(0, 160)
      );
    }
    const [shp, dbf] = await Promise.all([
      responses[0].arrayBuffer(),
      responses[1].arrayBuffer(),
    ]);
    // Prevent SPA fallback HTML (commonly returned for missing static URLs) from
    // reaching the parser and surfacing as a misleading "unsupported shape type".
    const shpHeader = new DataView(shp);
    if (
      shp.byteLength < 100 ||
      shpHeader.getInt32(0, false) !== 9994 ||
      ![3, 5, 13, 15, 23, 25].includes(shpHeader.getInt32(32, true))
    ) {
      throw new Error(
        `海洋 SHP 资源不是有效的 Shapefile，请检查 dataPath：${base}/ocean_sea_1.shp`
      );
    }
    const [geojson, worldData] = await Promise.all([
      shapefile.read(shp, dbf, { encoding: "windows-1252" }),
      responses[3].json(),
    ]);
    const regions = (geojson.features || []).flatMap((feature) => {
      const geometry = feature.geometry;
      if (!geometry) return [];
      const lines =
        geometry.type === "LineString"
          ? [geometry.coordinates]
          : geometry.type === "MultiLineString"
          ? geometry.coordinates
          : [];
      const rings = lines.filter(
        (ring) =>
          ring.length >= 4 &&
          ring[0][0] === ring[ring.length - 1][0] &&
          ring[0][1] === ring[ring.length - 1][1]
      );
      return rings.length
        ? [
            {
              name: String(
                (feature.properties && feature.properties.Name) || ""
              ),
              rings,
            },
          ]
        : [];
    });
    if (!regions.length) throw new Error("海洋矢量中没有可用的闭合区域");
    return { regions, worldData };
  }

  createLandMask(regions, worldData) {
    const canvas = document.createElement("canvas");
    canvas.width = 4096;
    canvas.height = 2048;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器无法创建全球海陆遮罩");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const drawRing = (ring, shift) => {
      if (!ring || ring.length < 4) return;
      const points = [];
      let previous = ring[0][0];
      ring.slice(0, -1).forEach(([lon, lat], index) => {
        if (index) {
          while (lon - previous > 180) lon -= 360;
          while (lon - previous < -180) lon += 360;
        }
        previous = lon;
        points.push([lon + shift, lat]);
      });
      if (
        Math.max(...points.map((p) => p[0])) < -180 ||
        Math.min(...points.map((p) => p[0])) > 180
      )
        return;
      points.forEach(([lon, lat], index) => {
        const x = ((lon + 180) / 360) * canvas.width;
        const y = ((90 - lat) / 180) * canvas.height;
        index ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      });
      ctx.closePath();
    };
    const polygon = (rings, color) =>
      [-360, 0, 360].forEach((shift) => {
        ctx.beginPath();
        rings.forEach((ring) => drawRing(ring, shift));
        ctx.fillStyle = color;
        ctx.fill("evenodd");
      });
    const worldRing = (coordinates) =>
      coordinates.filter(
        (p) =>
          Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])
      );
    const worldPolygon = (rings) => polygon(rings.map(worldRing), "#fff");
    worldData.features.forEach((feature) => {
      const geometry = feature.geometry;
      if (!geometry) return;
      if (geometry.type === "Polygon") worldPolygon(geometry.coordinates);
      if (geometry.type === "MultiPolygon")
        geometry.coordinates.forEach(worldPolygon);
    });
    // SHP 的内海闭合线补足国家边界数据中的内海空缺。
    regions.forEach(({ name, rings }) => {
      if (CLOSED_SEAS.has(name)) polygon(rings, "#000");
    });
    return canvas;
  }

  material(type, uniforms, source, materials, translucent = false) {
    return new this.Cesium.Material({
      translucent,
      fabric: { type, uniforms, source, materials },
    });
  }

  build(regions, worldData, mode) {
    const C = this.Cesium;
    const { viewer, options } = this;
    const mask = this.createLandMask(regions, worldData);
    this.previousMaterial = viewer.scene.globe.material;
    this.activeMaterial = this.material(
      "ReusableOceanLandMask",
      { landMask: mask },
      `
      uniform sampler2D landMask;
      czm_material czm_getMaterial(czm_materialInput materialInput) {
        vec3 worldPosition = (czm_inverseView * vec4(-materialInput.positionToEyeEC, 1.0)).xyz;
        vec3 normal = normalize(worldPosition * vec3(1.0, 1.0, 1.006739497));
        vec2 uv = czm_ellipsoidWgs84TextureCoordinates(normal);
        if (texture2D(landMask, uv).r < 0.5) discard;
        czm_material material = czm_getDefaultMaterial(materialInput);
        material.diffuse = vec3(0.0); material.alpha = 0.0; return material;
      }`
    );
    viewer.scene.globe.material = this.activeMaterial;
    viewer.scene.globe.depthTestAgainstTerrain = true;
    const width = mask.width;
    const height = mask.height;
    const pixels = mask.getContext("2d").getImageData(0, 0, width, height).data;
    const floorInstances = [];
    const step = 4;
    for (let south = -88; south < 88; south += step) {
      for (let west = -180; west < 180; west += step) {
        const x0 = Math.max(0, Math.floor(((west + 180) / 360) * width) - 1);
        const x1 = Math.min(
          width,
          Math.ceil(((west + step + 180) / 360) * width) + 1
        );
        const y0 = Math.max(
          0,
          Math.floor(((90 - south - step) / 180) * height) - 1
        );
        const y1 = Math.min(
          height,
          Math.ceil(((90 - south) / 180) * height) + 1
        );
        let containsWater = false;
        for (let y = y0; y < y1 && !containsWater; y++)
          for (let x = x0; x < x1; x++)
            if (pixels[(y * width + x) * 4] < 128) {
              containsWater = true;
              break;
            }
        if (!containsWater) continue;
        const rectangle = C.Rectangle.fromDegrees(
          west,
          south,
          west + step,
          south + step
        );
        floorInstances.push(
          new C.GeometryInstance({
            geometry: new C.RectangleGeometry({
              rectangle,
              height: -options.depth,
              vertexFormat:
                C.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat,
            }),
          })
        );
      }
    }
    const floorMaterial = this.floorMaterial();
    const floor = new C.Primitive({
      geometryInstances: floorInstances,
      appearance: new C.MaterialAppearance({
        material: floorMaterial,
        closed: true,
        faceForward: true,
        materialSupport: C.MaterialAppearance.MaterialSupport.TEXTURED,
      }),
      allowPicking: false,
    });
    viewer.scene.primitives.add(floor);
    this.primitives.push(floor);
    if (mode === "water") {
      const waterInstances = [];
      const waterStep = 3;
      for (let south = -87; south < 87; south += waterStep) {
        for (let west = -180; west < 180; west += waterStep) {
          const x0 = Math.max(0, Math.floor(((west + 180) / 360) * width) - 1);
          const x1 = Math.min(
            width,
            Math.ceil(((west + waterStep + 180) / 360) * width) + 1
          );
          const y0 = Math.max(
            0,
            Math.floor(((90 - south - waterStep) / 180) * height) - 1
          );
          const y1 = Math.min(
            height,
            Math.ceil(((90 - south) / 180) * height) + 1
          );
          let containsWater = false;
          for (let y = y0; y < y1 && !containsWater; y++)
            for (let x = x0; x < x1; x++)
              if (pixels[(y * width + x) * 4] < 128) {
                containsWater = true;
                break;
              }
          if (!containsWater) continue;
          const rectangle = C.Rectangle.fromDegrees(
            west,
            south,
            west + waterStep,
            south + waterStep
          );
          const nearSubmarine =
            options.submarine &&
            west <= options.submarine.longitude &&
            options.submarine.longitude < west + waterStep &&
            south <= options.submarine.latitude &&
            options.submarine.latitude < south + waterStep;
          waterInstances.push(
            new C.GeometryInstance({
              geometry: new C.RectangleGeometry({
                rectangle,
                height: 30,
                granularity: nearSubmarine
                  ? C.Math.toRadians(0.125)
                  : undefined,
                vertexFormat: C.EllipsoidSurfaceAppearance.VERTEX_FORMAT,
              }),
            })
          );
        }
      }
      const water = new C.Primitive({
        geometryInstances: waterInstances,
        appearance: new C.EllipsoidSurfaceAppearance({
          material: this.waterMaterial(mask),
          aboveGround: true,
          faceForward: false,
          renderState: { cull: { enabled: true } },
        }),
        allowPicking: false,
      });
      viewer.scene.primitives.add(water);
      this.primitives.push(water);
      // 可选的水下模型跟随水面模式启停，配置 submarine.uri 与经纬度即可扩展。
      if (options.submarine) {
        const submarine = viewer.entities.add({
          name: options.submarine.name || "水下模型",
          position: C.Cartesian3.fromDegrees(
            options.submarine.longitude,
            options.submarine.latitude,
            options.submarine.height
          ),
          model: {
            uri: options.submarine.uri,
            scale: options.submarine.scale || 1,
            heightReference: C.HeightReference.NONE,
          },
        });
        this.entities.push(submarine);
      }
    }
    this.addCoastWalls(worldData, mask);
    viewer.scene.requestRender();
  }

  floorMaterial() {
    const { Cesium: C, options } = this;
    const image = {
      type: "Image",
      uniforms: {
        image: options.floorImage,
        repeat: options.floorRepeat,
      },
    };
    return this.material(
      "ReusableOceanFloor",
      {
        sedimentShadow: C.Color.fromCssColorString(options.floorShadow),
        sedimentHighlight: C.Color.fromCssColorString(options.floorHighlight),
      },
      `uniform vec4 sedimentShadow; uniform vec4 sedimentHighlight; czm_material czm_getMaterial(czm_materialInput materialInput) { czm_material sediment = image; float grain = dot(sediment.diffuse, vec3(0.2126,0.7152,0.0722)); sediment.diffuse = mix(sedimentShadow.rgb, sedimentHighlight.rgb, grain); sediment.alpha = 1.0; return sediment; }`,
      { image }
    );
  }

  waterMaterial(mask) {
    const { Cesium: C, options } = this;
    const inner = {
      type: "Water",
      uniforms: {
        normalMap: options.waterNormalMap,
        frequency: options.waterFrequency,
        animationSpeed: options.waterAnimationSpeed,
        amplitude: options.waterAmplitude,
        baseWaterColor: options.waterBaseColor,
        blendColor: options.waterBlendColor,
      },
    };
    return this.material(
      "ReusableCoastWater",
      { landMask: mask },
      `uniform sampler2D landMask; czm_material czm_getMaterial(czm_materialInput materialInput) { vec3 worldPosition = (czm_inverseView * vec4(-materialInput.positionToEyeEC,1.0)).xyz; vec3 normal = normalize(worldPosition * vec3(1.0,1.0,1.006739497)); vec2 uv = czm_ellipsoidWgs84TextureCoordinates(normal); if(texture2D(landMask,uv).r >= 0.5) discard; return water; }`,
      { water: inner },
      true
    );
  }

  addCoastWalls(worldData, mask) {
    const C = this.Cesium;
    // Country polygons include land borders, so retain only edges whose two
    // sides sample as different classes in the rendered land mask.
    const { width, height } = mask;
    const pixels = mask.getContext("2d").getImageData(0, 0, width, height).data;
    const landAt = (longitude, latitude) => {
      const lon = ((longitude + 180) % 360 + 360) % 360 - 180;
      const x = Math.max(0, Math.min(width - 1, Math.floor(((lon + 180) / 360) * width)));
      const y = Math.max(0, Math.min(height - 1, Math.floor(((90 - latitude) / 180) * height)));
      return pixels[(y * width + x) * 4] >= 128;
    };
    const shorelineRuns = [];
    const addRing = (ring) => {
      if (!ring || ring.length < 4) return;
      const unwrapped = [[ring[0][0], ring[0][1]]];
      for (let i = 1; i < ring.length; i++) {
        let longitude = ring[i][0];
        const previous = unwrapped[i - 1][0];
        while (longitude - previous > 180) longitude -= 360;
        while (longitude - previous < -180) longitude += 360;
        unwrapped.push([longitude, ring[i][1]]);
      }
      if (unwrapped[0][0] !== unwrapped.at(-1)[0] || unwrapped[0][1] !== unwrapped.at(-1)[1]) unwrapped.push([...unwrapped[0]]);
      let run = [];
      let pendingGap = [];
      for (let i = 0; i < unwrapped.length - 1; i++) {
        const a = unwrapped[i];
        const b = unwrapped[i + 1];
        const midLat = (a[1] + b[1]) * 0.5;
        const dx = (b[0] - a[0]) * Math.cos((midLat * Math.PI) / 180);
        const dy = b[1] - a[1];
        const length = Math.hypot(dx, dy);
        if (length < 1e-8) continue;
        const sampleCount = Math.max(1, Math.ceil(length / 0.04));
        for (let sample = 0; sample <= sampleCount; sample++) {
          const t = sample / sampleCount;
          const longitude = a[0] + (b[0] - a[0]) * t;
          const latitude = a[1] + (b[1] - a[1]) * t;
          const offset = 0.18;
          const normalLon = (-dy / length) * offset / Math.max(0.15, Math.cos((latitude * Math.PI) / 180));
          const normalLat = (dx / length) * offset;
          const acrossCoast = landAt(longitude + normalLon, latitude + normalLat) !== landAt(longitude - normalLon, latitude - normalLat);
          if (acrossCoast) {
            const last = run[run.length - 1];
            if (pendingGap.length <= 2) run.push(...pendingGap);
            else if (run.length >= 2) shorelineRuns.push(run);
            run = pendingGap.length <= 2 ? run : [];
            pendingGap = [];
            if (!last || last[0] !== longitude || last[1] !== latitude) run.push([longitude, latitude]);
          } else {
            pendingGap.push([longitude, latitude]);
            if (pendingGap.length > 2) {
              if (run.length >= 2) shorelineRuns.push(run);
              run = [];
              pendingGap = [];
            }
          }
        }
      }
      if (run.length >= 2) shorelineRuns.push(run);
    };
    const addPolygon = (polygon) => {
      if (polygon.length) addRing(polygon[0]);
    };
    worldData.features.forEach((feature) => {
      const geometry = feature.geometry;
      if (!geometry) return;
      if (geometry.type === "Polygon") addPolygon(geometry.coordinates);
      if (geometry.type === "MultiPolygon") geometry.coordinates.forEach(addPolygon);
    });
    const uniqueRuns = new Map();
    shorelineRuns.forEach((run) => {
      const points = run.map(([longitude, latitude]) =>
        `${longitude.toFixed(5)},${latitude.toFixed(5)}`
      );
      const forward = points.join(";");
      const reverse = points.reverse().join(";");
      const key = forward < reverse ? forward : reverse;
      if (!uniqueRuns.has(key)) uniqueRuns.set(key, run);
    });
    const instances = [...uniqueRuns.values()].map((run) => {
      const positions = C.Cartesian3.fromDegreesArray(run.flat());
      return new C.GeometryInstance({
        geometry: new C.WallGeometry({
          positions,
          maximumHeights: new Array(positions.length).fill(40),
          minimumHeights: new Array(positions.length).fill(-this.options.depth),
          vertexFormat: C.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat,
        }),
      });
    });
    const wallMaterial = this.material(
      "ReusableOceanRockWall",
      {},
      `czm_material czm_getMaterial(czm_materialInput materialInput) { czm_material m=image; m.alpha=1.0; return m; }`,
      {
        image: {
          type: "Image",
          uniforms: {
            image: this.options.wallImage,
            repeat: this.options.wallRepeat,
          },
        },
      }
    );
    if (!instances.length) return;
    const walls = new C.Primitive({
      geometryInstances: instances,
      appearance: new C.MaterialAppearance({
        material: wallMaterial,
        faceForward: true,
        translucent: false,
        materialSupport: C.MaterialAppearance.MaterialSupport.TEXTURED,
      }),
      allowPicking: false,
    });
    this.viewer.scene.primitives.add(walls);
    this.primitives.push(walls);
  }
}
