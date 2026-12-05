# Caveduck 图片轮播与媒体抓取机制逆向笔记

> 整理自 `caveduck.io` 生产环境 Next.js / Turbopack 客户端 bundle（`research/caveduck_raw/chunks/`，共 99 个本地 chunk，`char_detail.html` 69 个 chunk 完整抓取）与公开 API 实测样本（`sample_afc12b6f-65d3-4572-aa19-41dfa122dcbe.json`）。

---

## 1. 一图多变体模型与 CDN 规则

### 1.1 CDN 域名与 Cloudflare Image Resizing
- 主 CDN 域名：`cdn.caveduck.io`；历史/别名域名：`i.cvdk.io`（在 `3y7m68dgrylax.js` 的 Markdown/HTML 改写逻辑中会将 `i.cvdk.io` 统一归一到 `cdn.caveduck.io`）。
- 协议：`1fsn9h155duin.js`（module `162335`）强制把 `http:` 升级为 `https:`，并使用 Cloudflare Image Resizing 路径格式：
  ```
  https://cdn.caveduck.io/cdn-cgi/image/<按 key 字母序排列的逗号参数>/<origin-path>
  ```
  支持参数映射：`anim`, `background`, `blur`, `border`, `brightness`, `compression`, `contrast`, `dpr`, `fit`, `f`/`format`, `flip`, `g`/`gravity`, `h`/`height`, `metadata`, `onerror`, `q`/`quality`, `rotate`, `saturation`, `sharpen`, `trim*`, `w`/`width`。
- 聊天消息与角色正文 Markdown 图片（`3y7m68dgrylax.js`）：使用 `/cdn-cgi/image/format=auto,width=768` 生成 `1x / 1.5x / 2x` `srcset`，`media=video` 或视频链接渲染为 `<video>`。

### 1.2 `media` 对象结构与变体命名
从 `1fsn9h155duin.js`（module `88354`、`911400`）和公开 JSON 实测可见，每张媒体拥有：
- `files[]`：允许变体名 `["standard", "160x160", "poster", "1920x", "1280x", "960x"]`。
  - **注意 `standard` 并非总是视频**：动态立绘里 `standard` 是 `video/mp4`（如 640x936），静态立绘里 `standard` 是 `image/webp`（如 640x935，见 `sample_afc12b6f...json`）。必须按 `mimetype.startsWith('video/')` 区分，不能仅凭 `name === 'standard'` 当视频处理。
  - `160x160`：列表/缩略图条小图（可以是 `image/webp` 或 `video/mp4`）。
  - `poster`：动态封面的静态首帧（`image/webp`）。
  - `1280x` / `1920x`：高分辨率原图（例如 832x1216 `image/webp`）。
- `enlargement`（大图增强字段）：
  - 仅用于非视频、无 `duration` 动图时的高清弹窗/大图（module `911400` 校验：`name === '960x'`, `mimetype === 'image/webp'`, `0 < width <= 960`, `url` 位于 `https://cdn.caveduck.io/charim-960x/`）。

### 1.3 原生加载策略（`StoredImage` / module `509057`）
- **尺寸感知与 `srcset` 选优**：
  - 使用 `ResizeObserver` 监听渲染容器实际宽高，结合 `devicePixelRatio`（`1x / 1.5x / 2x`）计算覆盖率 `coverage = Math.min(file.width / (targetW * dpr), file.height / (targetH * dpr))`，优先选满足 `coverage >= 1` 的最小像素面积变体，否则退回 `coverage` 最大者。
  - 若 `enlargement` 404/加载失败（`onError`），自动降级回普通 `files` 或 `/cdn-cgi/image/` 路径。
- **视频按需播放（`IntersectionObserver`）**：
  - 监听参数 `{ rootMargin: "50px", threshold: 0.1 }`。
  - 首次进入视口（含 50px 预加载边距）才赋值 `video.src`，离屏后暂停（`pause()`），销毁或隐藏时 `removeAttribute("src"); load()` 释放解码资源。

---

## 2. 角色详情页轮播与相册交互（`2lzddh8s-00f7.js`）

### 2.1 Hero 主封面展示
- 容器比例：`aspect-[3/4]`（桌面端 `md:aspect-poster`），背景纯黑 `bg-black` 圆角 `rounded-lg`。
- 点击切换裁剪模式：`object-cover object-center`（默认铺满裁剪） <-> `object-contain object-top`（点击完整显示不裁头）。
- 左右切换按钮：仅当已解锁项（`watched`）大于 1 时显示两侧半透明圆形箭头（`size-10 rounded-full`）。
- 邻近预加载：每次当前索引变化，用 `new Image().srcset = ...` 预加载 `(index - 1 + len) % len` 与 `(index + 1) % len`。

### 2.2 缩略图条（`album-swiper`）
- 横向 Swiper 缩略图条：移动端展示 `5.5` 张、桌面端（`>= 768px`）展示 `10.5` 张，支持鼠标滚轮横向滚动与滚动条。
- 上限策略：缩略图条最多展示 60 张；若总数更多或存在未显示项，尾部展示 `+N`（`album-view-all`）按钮触发全量相册弹窗。
- 视觉状态：当前选中项高亮边框 + `brightness-100`，未选中已解锁项 `brightness-75`，未解锁锁定项 `brightness-50` 并附带锁图标。

### 2.3 全量相册弹窗 & 大图灯箱（`ImageViewer` / `0_n6ks6ynnn46.js`）
- 全量弹窗支持分页拉取（每页 60 条，`virtualizer` 估算行高 `220px`），展示全部已解锁/未解锁项，点击已解锁项进入灯箱大图。
- 灯箱交互：
  - 键盘：`ArrowLeft` / `ArrowRight` 切换上一张 / 下一张，`Escape` 关闭。
  - 指针/触控手势：`pointerdown` 记录起点，`pointermove` 跟踪位移，`pointerup` 时水平位移 `|deltaX| > 50px` 触发切换（`deltaX > 0` 下一张，`deltaX < 0` 上一张）。
  - 灯箱同样在后台预加载前一张 `[prev, next]` 大图（使用 `enlargement` / `1920x` / `width: 800` 优先级）。

---

## 3. 相册后端接口（`0j5pwann1w1t7.js` module `837358`）

需要用户态 `Cookie`（`auth_token` 等；匿名访问返回 `401 Unauthorized`）：
- 全量相册（含快照可选）：
  `GET https://caveduck.io/api/album/character/<uuid>?restriction_mode=visible&include_snapshots=true`
- 表情差分分页（超过 60 张时使用，`page` 从 `0` 开始）：
  `GET https://caveduck.io/api/album/character/<uuid>/expressions?page=0&num_per_page=60&restriction_mode=visible`
- 快照分页：
  `GET https://caveduck.io/api/album/character/<uuid>/snapshots?page=0&num_per_page=60`

---

## 4. 本地平台（`caveduck-platform`）贴近原生体验的改造清单

1. **`src/core/mediaAssets.js`**：
   - 修复 `pickMediaFiles(files, enlargement)`：`standard` 按 MIME 区分 `video` 与静态图 `standard`，并抽取 `large`（`1920x` / `1280x`）与 `enlargement`（`960x`）。
   - 新增 `normalizeCaveduckMediaUrl()`：将 `i.cvdk.io` 归一到 `cdn.caveduck.io`、升级 HTTPS、展开 `/cdn-cgi/image/<opts>/...` 原始资源地址。
   - 增强 HTML 媒体提取/改写：支持 `srcset`、`<source srcset>`、`data-src` / `data-original` / `data-lazy-src`、CSS `image-set()` 与 `&amp;` 实体。
   - 支持 `album[]` 与 `cover.enlargement` 的归一化、下载计划与本地化写回。
2. **`src/core/gallery.js` & `/api/characters/:id/gallery`**：
   - 将 `cover`、`album`、`expressions`、`sceneMedia`、`prologues[].titleImage`、`inline` 合并去重为统一有序画廊列表，区分类型、高清大图、缩略图、视频与锁定/NSFW 状态。
3. **`src/service/puller.js`**：
   - 在携带 Cookie 时尝试拉取 `/api/album/character/<uuid>` 与分页 `/expressions`（未登录或 401/403 静默跳过，不阻塞主拉取）。
   - 媒体下载增加合理 `Accept` 头、429/5xx/网络抖动单次重试，以及 `text/html` 错误页拦截。
4. **前端（`web/index.html`、`web/app.js`、`web/style.css`）**：
   - 角色详情封面改为原生 `aspect-[3/4]` 轮播舞台：视频 `IntersectionObserver` 可见播放/离屏暂停、点击切换 `cover`/`contain` + 放大镜按钮开灯箱、左右箭头、邻近预加载、指针左右滑（`50px` 阈值）。
   - 下方横向缩略图条支持鼠标滚轮横向滚动、视频/锁定角标与 `+N / 查看全部` 模态网格。
   - 灯箱支持前后切换、键盘方向键、触摸滑动、图片与视频渲染以及计数/说明栏。
