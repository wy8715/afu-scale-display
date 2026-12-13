# AntAF · 蚂蚁阿福体重秤大屏

把蚂蚁阿福体脂秤（AFU-WL-A1 / AFU-WL-TZ-A1）接入家庭网络：后端运行在 Debian 宿主机（`192.0.2.10:8765`，由 Caddy 反代为 `https://scale.example.com`），蓝牙采集、协议解析与体成分估算由 Chrome / Edge 的 **Web Bluetooth** 在本地完成；记录先写入 IndexedDB，联网时按 UUID 同步到服务端 SQLite，并可推送到 Intervals.icu 与 SparkyFitness。页面支持安装为 PWA，后端离线时仍可打开并称重。

后端**不操作蓝牙**，也不依赖 bleak：任何一台打开页面的设备（Windows 电脑、Android 手机等）都可以承担采集；iPad / 平板打开同一地址即可作为大屏查看。

***

## 原项目与署名

本项目基于 **ZeroOne**（GitHub：[ZeroOneCN/AntAF: 蚂蚁阿福体脂秤蓝牙协议网页端对接数据获取](https://github.com/ZeroOneCN/AntAF)）重构而来。原项目、协议研究与界面设计的版权归原作者所有；本仓库仅做个人家庭场景下的架构调整与功能扩展，转载请注明原仓库与作者。

协议与体成分口径参考：

- `ant-afu-welland-scale`：蚂蚁阿福秤协议与体成分实现
- `ha-miscale2`、`icomon_scale`：体成分公式与分级口径
- Mifflin-St Jeor 基础代谢公式（1990）

***

## 项目简介

- **服务端**：Python + aiohttp，接收 PWA 上传的完整记录、SQLite 存储、WebSocket 广播与外部推送；不再操作或解析实时蓝牙帧；
- **采集端**：浏览器通过 Web Bluetooth 连接体脂秤，在本地解析 FFB2 通知、估算体成分，并把记录写入 IndexedDB；
- **展示端**：大屏仪表盘（体重居中、指标环绕）+ 全部指标抽屉 + 独立趋势图表页；
- **PWA**：manifest + Service Worker 缓存页面静态资源；IndexedDB 保存业务记录，二者完全分开；
- **数据**：稳定读数先本地保存（pending），联网后 `POST /api/weight` 同步（synced），服务端按 UUID 去重。

```
体脂秤 ──BLE──▶ Chrome / Edge（Web Bluetooth）
                    │ 本地协议解析 + BIA 体成分估算
                    ▼
              IndexedDB（pending / synced）
                    │ POST /api/weight（UUID 幂等）
                    ▼
                server.py ──▶ SQLite：weight/antaf.db
                    ├──▶ 推送：Intervals.icu / SparkyFitness
                    └──▶ WebSocket 广播 ──▶ 大屏 / 手机

Service Worker：只缓存 /、bundle.js、style.css、charts.html 等静态资源
```

***

## 功能

- **手动连接**：点击顶部「连接体脂秤」，选择 `AFU*` 设备即可；断线后再次点击重连。浏览器安全模型要求 Web Bluetooth 必须由用户手势发起，因此没有后台静默扫描/自动连接；
- **实时称重**：通知帧在浏览器本地解析，重量随踩秤即时刷新，稳定后自动建档（0.01 kg）；
- **阻抗与体成分**：浏览器写入本地构造的时间 + 用户资料包使能阻抗测量；收到阻抗后用与后端一致的 BIA 公式在本地估算 18+ 项指标；
- **多成员档案**：先测量、后归属；姓名、身高、年龄、性别、标识色；资料变更后自动重算该成员名下记录；
- **自动归属建议**：按各成员最近体重推荐最接近的人，一键归属或放弃本次；
- **大屏仪表盘**：BMI、体脂率、肌肉量、水分率环绕展示；抽屉展开全部指标、7/30 天迷你趋势与记录；
- **独立图表页**：ECharts 绘制体重、体脂率、肌肉量、水分率、BMI 趋势，平滑曲线 + 渐变填充 + hover 提示 + 正常范围底色 + 异常点标记；按成员 / 范围（7/30/90 天、全部）筛选，30 秒自动刷新；后端离线时自动回退到本机 IndexedDB 记录；
- **PWA 安装**：manifest + Service Worker + 192/512 图标，Windows / Android Chrome、Edge 可安装为独立窗口应用；
- **离线可用**：页面静态资源由 Service Worker 缓存，后端离线时仍可打开；称重记录写入 IndexedDB，标为 pending，联网后自动同步并改为 synced；
- **离线记录面板**：抽屉中展示待同步 / 已同步记录，支持手动「立即同步」；PWA 打开、每 30 秒、网络恢复时自动尝试；
- **UUID 去重**：每条本地记录自带 UUID，后端 `POST /api/weight` 幂等入库，重复上传不会重复写库或重复推送；
- **本地持久化**：SQLite 保存服务端记录，IndexedDB 保存浏览器离线记录，Service Worker 缓存只放静态资源；
- **数据接口**：只读 JSON API（records / users / latest / export），带 CORS；提供 `/api/weight` 同步接口与记录级手动上传接口；
- **外部推送**：支持自动推送或手动上传到 Intervals.icu 与 SparkyFitness；API Key 只保存在本地 `config.local.json`，已被 `.gitignore` 忽略；
- **手动选择上传**：记录行右侧分开的 `ICU` / `Sparky` 按钮可直接上传某一条测量，适合一天多次测量时由用户决定写入哪个平台；完整趋势页下方也提供同样按钮；
- **适老与大屏适配**：大字号、大触控区，iPad 横竖屏、手机与窄屏自适应；深浅主题切换。

### 重构历程

1. **后端蓝牙阶段**：服务端用 bleak 扫描并直连体脂秤；
2. **Web Bluetooth 阶段**：移除 bleak，蓝牙采集交给浏览器，后端只解析帧；
3. **当前阶段**：受浏览器安全限制，连接简化为手动点击；新增数据读取 API、独立趋势图表页、数据库路径说明、Intervals.icu / SparkyFitness 推送与隐私配置；
4. **部署与集成阶段**：SparkyFitness 官方 `health-data` 接口推送体重、体脂、肌肉、骨量、BMR；记录级手动选择上传（Intervals.icu / SparkyFitness）；systemd 后台运行与开机自启，配合 Docker Caddy 实现随时访问；
5. **PWA 与离线阶段**：浏览器本地解析协议与体成分，IndexedDB 保存 pending/synced 记录；Service Worker 缓存静态资源；`POST /api/weight` 按 UUID 幂等同步，后端离线也能称重。

***

## 环境要求

- **服务端**：Debian / Linux，Python 3.10+（已在 3.13 验证）；
- **反代**：Caddy 将 `https://scale.example.com` 反代到宿主机 `8765` 端口（WebSocket 自动升级）；
- **采集端**：Windows / Android 上的 Chrome 或 Edge；iOS Safari 不支持 Web Bluetooth，需使用 Bluefy 等浏览器；
- **安全上下文**：Web Bluetooth 只能在 HTTPS 或 `localhost` 下使用。请通过 `https://scale.example.com` 打开页面；`http://192.0.2.10:8765` 只能查看数据，不能连接体脂秤；
- **Tailscale**：`http://<tailscale-ip>:8765` 同样只能查看；需要手机采集时可 `tailscale serve https / http://127.0.0.1:8765`。

***

## 快速开始

```bash
# 1. 安装依赖
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt

# 2. 启动服务（默认 0.0.0.0:8765）
./.venv/bin/python server.py
```

终端会打印访问地址。反代实际运行在 Docker 容器 `caddy`，配置文件为 `/path/to/caddy/conf/Caddyfile`：

```
scale.example.com {
    tls internal
    reverse_proxy 192.0.2.10:8765
}
```

保存后重载：

```bash
cd /path/to/caddy
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
# 或：docker restart caddy
```

### 后台运行与开机自启

仓库提供 `deploy/afu-scale.service` 与安装脚本：

```bash
# 先停掉当前手动运行的 server.py（在原终端按 Ctrl+C）
sudo deploy/install.sh
```

脚本会检查 8765 端口、按当前仓库路径与执行安装的用户渲染 unit、`enable --now` 并打印状态。手动安装（需先替换模板占位符）：

```bash
mkdir -p /etc/systemd/system
sed -e "s|__APP_DIR__|$PWD|g" \
    -e "s|__APP_USER__|$USER|g" \
    -e "s|__APP_GROUP__|$(id -gn)|g" \
    deploy/afu-scale.service | sudo tee /etc/systemd/system/afu-scale.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now afu-scale
```

常用命令：

```bash
systemctl status afu-scale
journalctl -u afu-scale -f
sudo systemctl restart afu-scale
sudo systemctl disable --now afu-scale   # 取消开机自启
```

说明：

- `deploy/install.sh` 会按当前仓库路径与执行安装的用户自动生成 systemd 单元；手动安装时请替换 `deploy/afu-scale.service` 中的 `__APP_DIR__`、`__APP_USER__`、`__APP_GROUP__`；
- 启动失败最常见原因是 8765 仍被手动进程占用，先 `Ctrl+C` 停掉再安装；
- Caddy 是 Docker 容器，`restart=unless-stopped`，Docker 已 enabled，服务器重启后会自动恢复；
- 请确保局域网内的 `scale.example.com` 能解析到 `192.0.2.10`（路由器 DNS 或各设备 hosts）；服务器 IP 变化时需同步修改 Caddyfile 与 DNS；
- 手机 / 电脑只需打开 `https://scale.example.com` 手动连接体脂秤，服务器本身不操作蓝牙。

### 第一次使用

1. 轻踩一下体脂秤唤醒（休眠时不会广播，浏览器搜不到）；
2. 点击顶部「连接体脂秤」，在系统弹窗选择 `AFU-WL-A1` / `AFU*`；
3. **光脚**站上去保持不动约 2 秒，中心显示实时重量；
4. 稳定后 1–3 秒秤会补发阻抗，页面提示「已保存 x.xx kg」；
5. 底部出现「归属给 ×××」时点击完成归属；也可在记录行手动选择；
6. 抽屉里的「完整图表」进入独立趋势页；
7. 关闭网页或体脂秤休眠后连接会断开，下次点击顶部状态重新连接。

***

## 数据存储

默认数据库文件：

```
/path/to/afu-scale-display/weight/antaf.db
```

同时会出现 SQLite 的 `antaf.db-wal`、`antaf.db-shm`（WAL 模式）。可用 `--db` 指定其他路径。

- **表结构**：`users`（成员档案）、`records`（测量记录）、`meta`（版本与体成分精度标记）；
- **records 字段**：`id`、`ts`（毫秒）、`kg`、`impedance`、`impedances`（JSON）、`user_id`、`user_name`、`profile`（JSON）、`body`（JSON，全部体成分）；
- **保留条数**：最多 200 条（`weight/db.py` 的 `MAX_RECORDS`），超出后自动删除最旧记录；
- **备份**（服务运行时也可安全执行）：

```bash
sqlite3 /path/to/afu-scale-display/weight/antaf.db \
  ".backup '/path/to/antaf-backup-$(date +%F).db'"
```

数据库文件、WAL 文件与 `config.local.json` 均已在 `.gitignore` 中忽略。

***

## 数据接口

数据读取接口为只读 JSON；另提供手动上传接口。全部支持 CORS（`GET` / `POST` / `OPTIONS`）。若启动时设置了 `--token`，需追加 `?token=令牌` 或复用页面 Cookie。

| 接口                            | 说明                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------- |
| `GET /api/records`            | 测量记录，按时间倒序。参数：`limit`（默认 100，最大 1000）、`user_id`、`since`、`until`（毫秒时间戳）            |
| `GET /api/users`              | 成员档案及各自记录数                                                                        |
| `GET /api/latest`             | 最近一条记录，可带 `user_id`                                                               |
| `GET /api/export`             | 全部成员与记录，便于备份 / 同步                                                                 |
| `GET /api/status`             | 调试快照：实时状态、采集端、最近帧、已启用的推送目标                                                        |
| `POST /api/weight`            | PWA 同步单条完整记录。请求体必须含 `uuid`、`ts`、`kg`；同一 `uuid` 幂等返回 `duplicate: true`             |
| `POST /api/records/{id}/push` | 手动上传指定记录。请求体 `{"targets": ["intervals", "sparkyfitness"]}`，省略 targets 时上传到全部已启用目标 |

```bash
curl 'https://scale.example.com/api/latest'
curl 'https://scale.example.com/api/records?limit=30'
curl 'https://scale.example.com/api/records?since=1795000000000&user_id=u_xxx'

# 手动上传某条记录
curl -X POST 'https://scale.example.com/api/records/r_1a2b3c4d/push' \
  -H 'Content-Type: application/json' \
  -d '{"targets":["intervals","sparkyfitness"]}'

# PWA 同步一条完整记录（uuid 幂等）
curl -X POST 'https://scale.example.com/api/weight' \
  -H 'Content-Type: application/json' \
  -d '{"uuid":"11111111-2222-4333-8444-555555555555","ts":1795800000000,"kg":70.0,"impedance":520,"profile":{"height_cm":173,"age":25,"sex":"male"}}'
```

单条记录示例：

```json
{
  "id": "r_1a2b3c4d",
  "ts": 1795783830307,
  "kg": 70.0,
  "impedance": 520.0,
  "impedances": [520, 540],
  "user_id": "u_1234abcd",
  "user_name": "我",
  "profile": { "height_cm": 173, "age": 25, "sex": "male" },
  "body": {
    "bmi": 23.39, "body_fat": 17.53, "fat_mass": 12.27,
    "muscle": 53.2, "skeletal_muscle": 30.1, "water": 57.7,
    "bone": 3.1, "protein_mass": 11.2, "bmr": 1560,
    "visceral_fat": 7, "lean_mass": 57.73
  }
}
```

未归属记录也会有 `profile` 与 `body`（测量当时生效档案的估算值），归属后会按该成员资料重算并覆盖。

***

## PWA 与离线记录

### 安装

- **Windows / Android**：Chrome / Edge 打开 `https://scale.example.com`，使用地址栏安装图标或页面顶部「安装」按钮，安装后从桌面独立打开；
- **iOS**：Safari「分享 → 添加到主屏幕」；Safari 不支持 Web Bluetooth，称重请使用 Bluefy 等支持 Web Bluetooth 的浏览器。

### 两层存储，互不混用

| 层级     | 技术                                          | 内容                                                                   |
| ------ | ------------------------------------------- | -------------------------------------------------------------------- |
| 页面静态资源 | Service Worker Cache（`afu-static-v5`）       | `/`、`bundle.js`、`style.css`、`three.min.js`、`echarts.min.js`、`charts.html`、manifest、图标 |
| 业务测量记录 | IndexedDB（`afu-scale-pwa` → `measurements`） | 完整体成分、`uuid`、`status`（pending / synced）                              |
| 服务端记录  | SQLite                                      | `weight/antaf.db`                                                    |

- Service Worker **不缓存** `/api/` 与 `/ws`；
- 每次稳定称重先在浏览器本地计算并写入 IndexedDB，`status=pending`；
- `POST /api/weight` 成功后改为 `synced`；后端不可达则保留 pending；
- PWA 打开、每 30 秒、网络恢复、点击「立即同步」时自动重试 pending 队列；
- 后端按 `uuid` 幂等去重，重复上传不会重复入库，也不会重复触发自动推送；
- 抽屉底部「离线记录」面板展示待同步 / 已同步数量与明细；
- **无痕 / 隐私模式**下 IndexedDB 可能不会持久保存，页面已固定提示；请使用普通窗口并允许本站存储。

### 离线档案

- 浏览器会把服务端下发的资料包（身高 / 年龄 / 性别）缓存到 `localStorage`（`afu.localProfile.v1`）；
- 离线时使用缓存档案计算体成分；若从未联网加载过资料，则使用默认 173 cm / 25 岁 / 男，并在离线面板提示「离线档案为默认值」；
- 联网后服务端资料包会自动刷新；同步后的记录在页面归属到成员时，会按成员真实资料重新计算体成分。

### Service Worker 更新

修改 `index.html`、CSS 或 bundle 后，请提升 [sw.js](weight/web/sw.js) 里的 `CACHE_NAME`（例如 `v5` → `v6`），否则已安装的 PWA 可能继续使用旧缓存。

## 趋势图表

打开 `https://scale.example.com/static/charts.html`，或在大屏抽屉的「趋势」右侧点击「完整图表」。

- 数据来源：`/api/records`（SQLite）；后端不可达时回退到本机 IndexedDB，页面标注「后端离线」；
- 指标：体重、体脂率、肌肉量、水分率、BMI；
- 范围：近 7 / 30 / 90 天、全部；
- 曲线使用 ECharts：`smooth` 平滑、渐变面积填充、hover 十字轴提示；绿色阴影 + 上下边界浅绿虚线表示参考正常范围（体重按 BMI 18.5–24 折算，体脂 / 水分区分性别），线末端标注边界值，超出范围的点显示为橙色；范围随指标 / 性别 / 时间范围自动切换，深色主题使用更亮的绿色；
- 切换指标或范围时带过渡动画，坐标轴为浅色虚线，适配深色 / 浅色主题；
- 可按成员筛选，显示最新值、较上次、最低、最高；
- 图表下方是**测量记录完整列表**（不受上方时间范围影响），右侧的 `ICU` / `Sparky` 按钮可直接把该条记录上传到对应平台；未配置的目标不会显示按钮。
- 每 30 秒自动刷新，也可手动刷新。

***

## 外部推送

支持两种上传方式：

- **自动推送**：测量保存后约 8 秒自动推送（`auto_push: true`）；
- **手动上传**：打开大屏抽屉，记录行右侧有分开的 `ICU` 与 `Sparky` 按钮，点哪个就上传到哪个平台；完整趋势页下方的记录列表也有同样的按钮。适合一天多次测量时，由你选择最终写入外部应用的那一条。

> Intervals.icu 按日期覆盖当天 wellness；SparkyFitness 的 `/api/health-data` 是追加式写入，同一天多次上传会产生多条测量。建议保持 `auto_push: false`，每天只手动上传最终那条。

写入内容：

- **Intervals.icu**：`PUT /api/v1/athlete/{athlete_id}/wellness/{date}`，字段 `weight`、`bodyFat`；
- **SparkyFitness**：`POST /api/health-data`，默认推送 **体重、体脂率、肌肉量、骨量、BMR** 五项。该官方接口允许 `type` 为 `weight` 或任意自定义测量名，首次写入会自动创建对应分类；本项目用 `body fat`、`muscle`、`bone`、`bmr` 四个自定义名。

### 配置

```bash
cp config.example.json config.local.json
```

编辑 `config.local.json`（**不要提交到 Git**）：

```json
{
  "auto_push": false,
  "intervals": {
    "enabled": true,
    "base_url": "https://intervals.icu",
    "athlete_id": "i123456",
    "api_key": "你的 Intervals.icu API Key",
    "user_name": ""
  },
  "sparkyfitness": {
    "enabled": true,
    "base_url": "http://sparky.example.com:8080",
    "verify_ssl": true,
    "ca_file": "",
    "api_key": "你的 SparkyFitness API Key",
    "user_name": "",
    "metrics": ["weight", "body_fat", "muscle", "bone", "bmr"],
    "type_names": {
      "body_fat": "body fat",
      "muscle": "muscle",
      "bone": "bone",
      "bmr": "bmr"
    }
  }
}
```

- **Intervals.icu API Key**：`intervals.icu` → Settings → Developer Settings；`athlete_id` 形如 `i123456`；
- **SparkyFitness API Key**：Settings → Developer & Integrations → API Key Management，创建具备写入权限的 Key；`base_url` 填服务器根地址；
- **`auto_push`**：`true` 时测量后自动推送；`false` 或未配置时只能通过记录行的上传按钮手动上传（默认关闭，避免一天多次测量被自动写入）；
- **`user_name`**：留空表示所有测量都可上传（单用户场景）；填写成员姓名后，只允许该成员的记录。自动推送时，本应用是「先测量、后归属」，因此会等你完成归属后才推送；手动上传时，未归属或归属到其他成员的记录会被拒绝；
- **`metrics`**：SparkyFitness 要推送的指标，默认五项；只穿袜子等无阻抗的测量会跳过体脂、肌肉、骨量与 BMR，只推送体重；
- **`type_names`**：自定义测量名，必须与 SparkyFitness 中已有分类**大小写一致**；改名会创建新的分类。首次推送会自动创建这些分类；
- **`verify_ssl` / `ca_file`**：自建服务使用内网自签证书（例如 Caddy 的 `tls internal`）时，Python 默认会报 `CERTIFICATE_VERIFY_FAILED`。可设 `"verify_ssl": false` 跳过校验（仅限可信内网），或用 `"ca_file": "/path/root.crt"` 指定根证书；`verify_ssl` 默认 `true`；
- **`base_url`（Intervals）**：一般无需修改；如需测试或走代理，可指向兼容的自建地址。

### 密钥放在环境变量

密钥不会硬编码在代码里，也不会写进仓库。除 `config.local.json` 外，支持用环境变量覆盖敏感项（环境变量优先）：

| 环境变量 | 覆盖字段 |
| --- | --- |
| `AFU_SPARKY_API_KEY` | `sparkyfitness.api_key` |
| `AFU_SPARKY_BASE_URL` | `sparkyfitness.base_url` |
| `AFU_SPARKY_VERIFY_SSL` | `sparkyfitness.verify_ssl`（`0` / `false` / `no` 为关闭） |
| `AFU_INTERVALS_API_KEY` | `intervals.api_key` |
| `AFU_INTERVALS_ATHLETE_ID` | `intervals.athlete_id` |
| `AFU_INTERVALS_BASE_URL` | `intervals.base_url` |

systemd 部署时可写入 `/etc/afu-scale.env`（权限 `600`），并在 unit 中引用：

```ini
EnvironmentFile=-/etc/afu-scale.env
```

`enabled`、`metrics`、`type_names` 等非敏感项仍放在 `config.local.json`。

推送在后台异步执行，失败只写日志，不影响测量入库。推送结果可在服务日志中查看：

```
已推送到 Intervals.icu：HTTP 200
已推送到 SparkyFitness：HTTP 200
```

手动上传的结果以页面右下角提示显示（失败会带原因）；自动推送的结果写入服务日志。

### 隐私

- `config.local.json`、`.env`、SQLite 数据库及 WAL 文件均在 `.gitignore` 中；
- 密钥可通过环境变量提供（见上表），不必写入任何文件；`/etc/afu-scale.env` 建议 `chmod 600`；
- 仓库只包含 `config.example.json` 占位符，不含任何真实密钥；
- 同步接口 `POST /api/weight` 会校验 `uuid`、`ts`、`kg` 的格式与范围，并按 `uuid` 幂等去重；如需访问控制，可启动时加 `--token`；
- 提交前可用 `git status` 确认没有把本地配置加入版本库；
- 若密钥曾误提交，请立即在对应平台撤销并重新生成。

***

## 启动参数

| 参数               | 默认值                        | 说明                                                 |
| ---------------- | -------------------------- | -------------------------------------------------- |
| `--host`         | `0.0.0.0`                  | 监听地址                                               |
| `--port`         | `8765`                     | 监听端口                                               |
| `--token`        | 空                          | 访问令牌；设置后用 `https://scale.example.com/?token=令牌` 打开 |
| `--db`           | `weight/antaf.db`          | SQLite 数据库路径                                       |
| `--json`         | `weight/weight_store.json` | 旧 JSON 文件路径（首次迁移）                                  |
| `--config`       | `config.local.json`        | 外部推送配置路径                                           |
| `--scale-height` | `173`                      | 首次创建默认成员的身高（厘米）                                    |
| `--scale-age`    | `25`                       | 首次创建默认成员的年龄                                        |
| `--scale-sex`    | `male`                     | 首次创建默认成员的性别                                        |

***

## 协议与体成分

秤使用私有服务 `0xFFB0`：`FFB1` 写入、`FFB2` 通知，无需配对与认证。

- `0xD0`：时间 + 用户资料包（浏览器每 15 秒写入 `FFB1`，使能阻抗测量）；
- `0xD5`：体重包（32 位大端，低 18 位克数，bit31 稳定标志）；
- `0xD6`：阻抗包（通道数 + 各通道阻抗 + 体重编码）；
- `0xD8`：资料应答。

体成分（服务端 `weight/body_composition.py`）：BMI、体脂率、脂肪量、去脂体重、肌肉量、骨骼肌量、骨骼肌率、水分率、水分量、蛋白质、蛋白质率、骨量、骨率、基础代谢、内脏脂肪、皮下脂肪率、皮下脂肪量、体年龄、健康评分等。

***

## 开发

前端按 ES 模块拆分，浏览器加载拼接后的 `bundle.js`：

```bash
node weight/web/js/bundler.js
```

修改后把 `weight/web/index.html` 里的 `bundle.js?v=` 与 `style.css?v=` 版本号改成新值并强制刷新。

目录：

```
server.py                  HTTP / WebSocket 服务、记录 API、推送调度
weight/
  db.py                    SQLite：成员、记录、归属、体成分重算
  scale_protocol.py        BLE 帧协议（纯字节，无蓝牙依赖）
  body_composition.py      BIA 体成分公式
  integrations.py          Intervals.icu / SparkyFitness 推送
  web/
    index.html             大屏仪表盘
    charts.html            独立趋势图表页
    css/style.css          布局、主题、响应式
    js/ble.js              Web Bluetooth 手动连接与帧转发
    js/ws.js               WebSocket、心跳与消息分发
    js/render.js           仪表盘渲染
    js/state.js            前端状态
    js/main.js             入口与事件绑定
    js/bundler.js          构建脚本
    js/local-scale.js      浏览器本地协议解析 + 体成分估算
    js/localdb.js          IndexedDB 离线记录
    js/local-sync.js       pending 队列同步与连通性检测
    js/bundle.js           构建产物
  manifest.json            PWA 清单
  sw.js                    Service Worker（仅静态资源）
  icons/                   PWA 192 / 512 图标
  vendor/three.min.js      本地 three.js（离线可用）
config.example.json        推送配置模板（无密钥）
deploy/
  afu-scale.service        systemd 单元（后台运行 + 开机自启）
  install.sh               安装脚本（sudo 运行）
requirements.txt           aiohttp
```

项目目前没有自动化测试；改动后建议验证：手动连接与称重、保存提示与 `/api/records`、趋势页筛选、推送日志、PWA 安装与断网打开、离线记录 pending → synced、深浅主题与 iPad/手机布局。

***

## 故障排查

| 现象             | 处理                                                                                     |
| -------------- | -------------------------------------------------------------------------------------- |
| 页面一直 `--`      | 踩一下秤唤醒；确认设备名以 `AFU` 开头、电量与距离正常                                                         |
| 顶部「蓝牙不可用」      | 浏览器不支持 Web Bluetooth（如 iOS Safari）；改用 Chrome / Edge，iOS 用 Bluefy                       |
| 顶部「需 HTTPS」    | 当前是 http 地址；改用 `https://scale.example.com`                                             |
| 点击连接无弹窗        | 必须直接点击顶部按钮触发用户手势；确认系统蓝牙已开启                                                             |
| 连接失败 / 被占用     | 体脂秤同时只接受一个连接；先在原设备断开，或关闭其他页面                                                           |
| 保存后没有记录        | 查看服务日志「已保存测量记录」；`curl /api/latest`；确认站立稳定约 2 秒                                         |
| 趋势页为空          | 确认所选成员/范围；未归属记录也可在「全部」中查看                                                              |
| 无法安装 PWA       | 必须 HTTPS；确认 `/manifest.json`、`/sw.js`、`/icons/icon-192.png` 返回 200；Chrome 地址栏或页面顶部「安装」 |
| 断网后打不开页面       | Service Worker 需先在线加载并安装成功；检查 DevTools → Application → Service Workers，必要时强刷一次         |
| 离线记录一直 pending | 后端不可达或 `/api/weight` 失败；查看离线面板错误、服务日志；点「立即同步」重试                                        |
| PWA 仍是旧界面      | 提升 `weight/web/sw.js` 的 `CACHE_NAME`，刷新并在 DevTools 中更新 Service Worker                  |
| 无痕模式没有离线记录     | 隐私模式可能限制 IndexedDB 持久化；使用普通窗口并允许本站存储                                                   |
| 推送失败           | 查看日志中的 HTTP 状态；核对 API Key、`base_url`、`athlete_id` 与成员过滤                                |
| 局域网打不开         | 检查网段、AP 隔离、Caddy 状态与防火墙                                                                |

***

## 免责声明

本项目仅用于个人健康记录，体成分结果为估算值，不构成任何医疗建议或诊断依据。原项目与相关参考实现的版权归各自作者所有。
