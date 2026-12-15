# OceanExcavation

可移植的 Cesium 全球海洋挖方模块。除 Cesium（调用方提供）外，本目录包含本模块用到的解析代码、海陆数据和贴图/模型资源。

## 使用

将整个 `OceanExcavation` 目录复制到目标项目（例如 `src/utils/OceanExcavation`），并把 `data/` 与 `assets/` 原样复制到网站静态资源目录 `ocean-excavation/`。静态目录应至少包含 `data/world.json`、SHP/DBF/PRJ、`assets/waterNormals.jpg`。如需内置的默认海底贴图和潜艇模型，也保留并发布 `assets/` 全目录。

```js
import OceanExcavation from './OceanExcavation/OceanExcavation';
import { solideSoilMaterial } from './OceanExcavation/assets/terrainTextures';

const ocean = new OceanExcavation(Cesium, viewer, {
  floorImage: solideSoilMaterial,
  wallImage: solideSoilMaterial,
  dataPath: '/ocean-excavation/data',
  waterNormalMap: '/ocean-excavation/assets/waterNormals.jpg',
});

await ocean.setEnabled(true, 'image'); // 静态海底贴图挖方
await ocean.setEnabled(true, 'water'); // 动态水面挖方
ocean.setEnabled(false);               // 关闭并恢复地球材质
```

`dataPath` 和 `waterNormalMap` 是部署到其他项目时最常需要调整的路径。`floorImage` 可传入调用方自己的海底贴图；深度、重复次数、沉积物明暗颜色、水面频率/振幅/动画速度和可选潜艇配置均可通过构造参数覆盖。其中 `wallRepeat.x` 是侧壁贴图沿经度绕地球重复的次数（建议取整数，避免日期变更线处出现接缝），`wallRepeat.y` 是沿侧壁高度重复的次数。潜艇使用 `submarine: { uri, longitude, latitude, height, scale }`，不配置则不加载。

挖方深度远大于普通地形的深度范围，宿主项目建议在创建 Viewer 后开启 `viewer.scene.logarithmicDepthBuffer = true`（示例 `index.html` 已开启），避免拉近时因深度精度不足出现几何穿透。

## 数据来源与职责

- `data/world.json` 是全球陆地多边形，用于全球陆海遮罩和岸壁轮廓，是全球海洋范围的主要依据。
- `data/ocean_sea_1.shp/.dbf/.prj` 是原始海域矢量。当前逻辑用 SHP 中匹配到的闭合内海边界修正 `world.json` 的内海空缺；不会只依靠 SHP 的海岸线去拼全球海域，因此太平洋等全球外海由 `world.json` 的陆地反面覆盖。
- `vendor/shapefile.js` 是 shapefile 0.6.6 的浏览器发行单文件，不再依赖应用安装的 `shapefile` 包。
- `assets/terrainTextures.js`、`waterNormals.jpg`、`Victorious.gltf` 分别提供内置土质贴图、水面法线图和可选潜艇模型。Cesium 库本身仍由宿主项目提供。

本仓库的 Vue 构建会将 `data/` 和 `assets/` 复制到 `dist/ocean-excavation/`；迁移到其他构建系统时，需要配置等价的静态资源复制，并保证浏览器可通过上述 URL 读取文件。
