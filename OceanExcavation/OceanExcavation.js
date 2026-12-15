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
      // 侧壁贴图的 U 按地球经度展开（绕赤道重复 wallRepeat.x 次，建议取整数，
      // 这样日期变更线处也能首尾相接），V 按侧壁高度重复 wallRepeat.y 次。
      // 这样在国界处被拆分的海岸段之间贴图不会错位。
      wallRepeat: new Cesium.Cartesian2(1300, 30),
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
          faceForward: true,
          // 双面渲染，相机下潜到水面以下时仍能看到水面而不是直接穿透。
          renderState: { cull: { enabled: false } },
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
    this.addCoastWalls(worldData);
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
    // 视线与水面法线夹角余弦小于该值时，视线会越过海底从挖空的地球另一侧
    // 射出；实际可见海底的范围由此阈值决定（例如 depth=600km 时约 0.42）。
    const earthRadius = 6378137;
    const floorRadius = Math.max(0, earthRadius - Math.max(0, options.depth));
    const ratio = floorRadius / earthRadius;
    const grazingStart = Math.min(
      0.999,
      Math.sqrt(Math.max(0, 1 - ratio * ratio))
    );
    const grazingEnd = Math.min(1, grazingStart + 0.3);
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
      {
        landMask: mask,
        grazingColor: options.waterBaseColor.withAlpha(1.0),
        grazingStart,
        grazingEnd,
      },
      `
      uniform sampler2D landMask;
      uniform vec4 grazingColor;
      uniform float grazingStart;
      uniform float grazingEnd;
      czm_material czm_getMaterial(czm_materialInput materialInput) {
        vec3 worldPosition = (czm_inverseView * vec4(-materialInput.positionToEyeEC, 1.0)).xyz;
        vec3 normal = normalize(worldPosition * vec3(1.0, 1.0, 1.006739497));
        vec2 uv = czm_ellipsoidWgs84TextureCoordinates(normal);
        if (texture2D(landMask, uv).r >= 0.5) discard;
        czm_material m = water;
        // 掠射角下水面接近全透明时，会透过 60 万米的挖方空腔直接看到地球
        // 另一侧的墙体/背面。这里按菲涅尔效应在掠射角过渡为不透明深水色，
        // 俯视时仍保持半透明，不影响看水下。
        float facing = abs(dot(normalize(materialInput.normalEC), normalize(materialInput.positionToEyeEC)));
        float grazing = 1.0 - smoothstep(grazingStart, grazingEnd, facing);
        m.alpha = mix(m.alpha, 1.0, grazing);
        m.diffuse = mix(m.diffuse, grazingColor.rgb, grazing);
        return m;
      }`,
      { water: inner },
      true
    );
  }

  addCoastWalls(worldData) {
    const C = this.Cesium;
    // Country polygons contain both coastlines and land borders. A land border
    // has land on both sides, while a coastline has land on one side and sea on
    // the other, so classify whole polygon edges against the vector polygons.
    // Sampling the low-resolution land-mask raster made the same edge flip
    // back and forth along its length and cut the wall into thousands of tiny
    // runs (visible breaks in the side wall); vector classification is exact
    // and keeps each stretch of real coastline in one piece.
    const polygons = [];
    worldData.features.forEach((feature) => {
      const geometry = feature.geometry;
      if (!geometry) return;
      const list =
        geometry.type === "Polygon"
          ? [geometry.coordinates]
          : geometry.type === "MultiPolygon"
          ? geometry.coordinates
          : [];
      list.forEach((polygon) => {
        const rings = polygon
          .map((ring) =>
            ring.filter(
              (point) =>
                Array.isArray(point) &&
                Number.isFinite(point[0]) &&
                Number.isFinite(point[1])
            )
          )
          .filter((ring) => ring.length >= 3);
        if (!rings.length) return;
        const bounds = {
          minLon: Infinity,
          maxLon: -Infinity,
          minLat: Infinity,
          maxLat: -Infinity,
        };
        rings.forEach((ring) =>
          ring.forEach(([longitude, latitude]) => {
            if (longitude < bounds.minLon) bounds.minLon = longitude;
            if (longitude > bounds.maxLon) bounds.maxLon = longitude;
            if (latitude < bounds.minLat) bounds.minLat = latitude;
            if (latitude > bounds.maxLat) bounds.maxLat = latitude;
          })
        );
        polygons.push({ rings, ...bounds });
      });
    });

    // Uniform grid over the polygons, so each land test only inspects
    // polygons in the same 2-degree cell.
    const CELL = 2;
    const COLS = 360 / CELL;
    const ROWS = 180 / CELL;
    const grid = new Array(COLS * ROWS);
    polygons.forEach((polygon, index) => {
      const x0 = Math.max(0, Math.floor((polygon.minLon + 180) / CELL));
      const x1 = Math.min(COLS - 1, Math.floor((polygon.maxLon + 180) / CELL));
      const y0 = Math.max(0, Math.floor((polygon.minLat + 90) / CELL));
      const y1 = Math.min(ROWS - 1, Math.floor((polygon.maxLat + 90) / CELL));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const cell = grid[y * COLS + x];
          if (cell) cell.push(index);
          else grid[y * COLS + x] = [index];
        }
      }
    });
    const insidePolygon = (polygon, longitude, latitude) => {
      if (
        longitude < polygon.minLon ||
        longitude > polygon.maxLon ||
        latitude < polygon.minLat ||
        latitude > polygon.maxLat
      )
        return false;
      let inside = false;
      polygon.rings.forEach((ring) => {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const xi = ring[i][0];
          const yi = ring[i][1];
          const xj = ring[j][0];
          const yj = ring[j][1];
          if (
            yi > latitude !== yj > latitude &&
            longitude < ((xj - xi) * (latitude - yi)) / (yj - yi) + xi
          ) {
            inside = !inside;
          }
        }
      });
      return inside;
    };
    const isLand = (longitude, latitude) => {
      if (latitude > 90 || latitude < -90) return false;
      const lon = (((longitude + 180) % 360) + 360) % 360 - 180;
      const x = Math.min(
        COLS - 1,
        Math.max(0, Math.floor((lon + 180) / CELL))
      );
      const y = Math.min(
        ROWS - 1,
        Math.max(0, Math.floor((latitude + 90) / CELL))
      );
      const cell = grid[y * COLS + x];
      if (!cell) return false;
      for (let i = 0; i < cell.length; i++) {
        if (insidePolygon(polygons[cell[i]], lon, latitude)) return true;
      }
      return false;
    };
    // 0.002 度约 200 米：足以跨出边线，又不会越过狭窄的海岬和海峡。
    const coastOffset = 0.002;
    const isCoastEdge = (a, b) => {
      const midLatitude = (a[1] + b[1]) * 0.5;
      const dx = (b[0] - a[0]) * Math.cos((midLatitude * Math.PI) / 180);
      const dy = b[1] - a[1];
      const length = Math.hypot(dx, dy);
      if (length < 1e-9) return false;
      const samples = Math.max(3, Math.min(16, Math.ceil(length / 0.15)));
      let coast = 0;
      for (let sample = 0; sample < samples; sample++) {
        const t = (sample + 0.5) / samples;
        const longitude = a[0] + (b[0] - a[0]) * t;
        const latitude = a[1] + (b[1] - a[1]) * t;
        const cosLat = Math.max(0.15, Math.cos((latitude * Math.PI) / 180));
        const normalLon = -dy / length / cosLat;
        const normalLat = dx / length;
        const plus = isLand(
          longitude + normalLon * coastOffset,
          latitude + normalLat * coastOffset
        );
        const minus = isLand(
          longitude - normalLon * coastOffset,
          latitude - normalLat * coastOffset
        );
        if (plus !== minus) coast++;
      }
      return coast * 2 > samples;
    };

    const shorelineRuns = [];
    const addRing = (ring) => {
      if (!ring || ring.length < 4) return;
      const points = [];
      ring.forEach((point) => {
        if (
          !Array.isArray(point) ||
          !Number.isFinite(point[0]) ||
          !Number.isFinite(point[1])
        )
          return;
        let longitude = point[0];
        const latitude = point[1];
        const previous = points[points.length - 1];
        if (previous) {
          while (longitude - previous[0] > 180) longitude -= 360;
          while (longitude - previous[0] < -180) longitude += 360;
          if (previous[0] === longitude && previous[1] === latitude) return;
        }
        points.push([longitude, latitude]);
      });
      if (points.length < 4) return;
      const first = points[0];
      const last = points[points.length - 1];
      if (first[1] !== last[1] || Math.abs(first[0] - last[0]) > 1e-9) {
        let longitude = first[0];
        while (longitude - last[0] > 180) longitude -= 360;
        while (longitude - last[0] < -180) longitude += 360;
        points.push([longitude, first[1]]);
      }
      const edgeCount = points.length - 1;
      if (edgeCount < 3) return;
      const coast = new Array(edgeCount);
      let coastEdges = 0;
      for (let i = 0; i < edgeCount; i++) {
        coast[i] = isCoastEdge(points[i], points[i + 1]);
        if (coast[i]) coastEdges++;
      }
      if (!coastEdges) return;
      if (coastEdges === edgeCount) {
        shorelineRuns.push(points.slice());
        return;
      }
      // Start right after a non-coast edge so a coastal run that crosses the
      // ring's arbitrary start/end vertex is still emitted as one piece.
      const startEdge = coast.indexOf(false);
      const vertices = [];
      for (let k = 0; k <= edgeCount; k++) {
        const source = points[(startEdge + 1 + k) % edgeCount];
        let longitude = source[0];
        const latitude = source[1];
        const previous = vertices[vertices.length - 1];
        if (previous) {
          while (longitude - previous[0] > 180) longitude -= 360;
          while (longitude - previous[0] < -180) longitude += 360;
        }
        vertices.push([longitude, latitude]);
      }
      let run = [];
      for (let k = 0; k < edgeCount; k++) {
        if (coast[(startEdge + 1 + k) % edgeCount]) {
          if (!run.length) run.push(vertices[k]);
          run.push(vertices[k + 1]);
        } else {
          if (run.length >= 2) shorelineRuns.push(run);
          run = [];
        }
      }
      if (run.length >= 2) shorelineRuns.push(run);
    };
    worldData.features.forEach((feature) => {
      const geometry = feature.geometry;
      if (!geometry) return;
      const list =
        geometry.type === "Polygon"
          ? [geometry.coordinates]
          : geometry.type === "MultiPolygon"
          ? geometry.coordinates
          : [];
      list.forEach((polygon) => {
        if (polygon.length) addRing(polygon[0]);
      });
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
    if (!instances.length) return;
    const wallMaterial = this.material(
      "ReusableOceanRockWall",
      {
        wallImage: this.options.wallImage,
        wallRepeat: this.options.wallRepeat,
      },
      `
      uniform sampler2D wallImage;
      uniform vec2 wallRepeat;
      czm_material czm_getMaterial(czm_materialInput materialInput) {
        czm_material material = czm_getDefaultMaterial(materialInput);
        vec3 worldPosition = (czm_inverseView * vec4(-materialInput.positionToEyeEC, 1.0)).xyz;
        // WallGeometry gives every wall the same normalized 0-1 U span, so
        // separate runs would restart the texture and leave visible seams.
        // Use world longitude for U instead; it stays continuous across runs
        // and around the globe as long as wallRepeat.x is a whole number.
        float longitude = atan(worldPosition.y, worldPosition.x) / (2.0 * czm_pi) + 0.5;
        vec2 uv = vec2(longitude * wallRepeat.x, materialInput.st.y * wallRepeat.y);
        vec4 color = texture2D(wallImage, fract(uv));
        material.diffuse = color.rgb;
        material.alpha = 1.0;
        return material;
      }`
    );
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
