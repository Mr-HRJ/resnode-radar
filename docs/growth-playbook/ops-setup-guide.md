# 站长 10 分钟实操上线清单 (`ops-setup-guide.md`)

本手册专为 `vpsld.com` 站长编写，涵盖 **Telegram 自动播报频道与 Topics 讨论群搭建、微信/QQ 社群二维码挂载、Affiliate 推广码半自动扫描与配置、Google Search Console 及 Bing IndexNow 实时索引推送** 全流程闭环，10 分钟即可全部跑通。

---

## 一、3 分钟建好 Telegram 机器人、播报频道与 Topics 讨论群

### 1. 用 `@BotFather` 创建官方机器人
1. 在 Telegram 搜索并打开官方认证 **`@BotFather`**，发送 `/newbot`。
2. 按提示依次输入显示名称（如 `VPS雷达补货播报官`）与用户名（如 `vpsld_bot`）。
3. 复制返回的 HTTP API Token（形如 `7812345678:AAH...`），即为 **`TG_BOT_TOKEN`**。
4. 继续向 `@BotFather` 发送 `/setcommands`，绑定快捷查询指令：
   ```text
   stock - 查指定商家或线路实时现货（例：/stock bwh）
   home - 查真家宽/双ISP实时现货（例：/home US）
   hot - 查看最新补货与降价异动精选
   promo - 获取主流商家常驻循环优惠码
   help - 查看指令说明与官方社群入口
   ```

### 2. 创建公开频道 `@vpsld_radar` 并关联 Topics 讨论群 `@vpsld_chat`
1. 新建**公开频道（Public Channel）**，设置链接为 `t.me/vpsld_radar`（即 **`TG_CHANNEL_ID=@vpsld_radar`**）。
2. 新建**公开群组（Public Supergroup）**，设置链接为 `t.me/vpsld_chat`，在群组设置中开启 **Topics（话题模式）**，创建以下 4 个核心分区（与前端社群抽屉一一对应）：
   - `🔥 补货与降价热议`
   - `🏠 真家宽 / 双ISP 核验`
   - `⚡ CN2 / 9929 / CMIN2 回国线`
   - `💬 云主机运维吹水避坑`
3. 打开频道 `@vpsld_radar` 管理设置 → **讨论（Discussion）** → 绑定 `@vpsld_chat`（频道每条自动播报下方即会自动生成评论按钮）。
4. 将 `@vpsld_bot` 拉入频道 `@vpsld_radar` 与群组 `@vpsld_chat`，并授予**管理员发消息权限（Post Messages）**。

### 3. 在生产 VPS 上写入环境变量
生成一个高强度随机 Webhook 密钥：
```bash
openssl rand -hex 24
```
编辑生产服务器环境变量文件（如 `/etc/default/resnode-radar` 或 systemd override）：
```ini
SITE_URL=https://vpsld.com/
TG_BOT_TOKEN=7812345678:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TG_CHANNEL_ID=@vpsld_radar
TG_WEBHOOK_SECRET=刚才生成的48位随机hex字符串
```
重载并重启服务：
```bash
sudo systemctl daemon-reload
sudo systemctl restart resnode-radar resnode-radar-stats
```

### 4. 向 Telegram 注册 Webhook 与 `secret_token` 并校验回执
服务端 `/api/v1/tg/webhook` 强制校验请求头 `X-Telegram-Bot-Api-Secret-Token`，重启服务后务必执行 `setWebhook` 绑定线上 HTTPS 地址与一致的 `TG_WEBHOOK_SECRET`：
```bash
curl -fsS -X POST "https://api.telegram.org/bot${TG_BOT_TOKEN}/setWebhook" \
  -H "content-type: application/json" \
  -d "{\"url\":\"https://vpsld.com/api/v1/tg/webhook\",\"secret_token\":\"${TG_WEBHOOK_SECRET}\",\"allowed_updates\":[\"message\"]}"
```
随后通过 `getWebhookInfo` 核验注册状态（确认 `url` 为 `https://vpsld.com/api/v1/tg/webhook`、`pending_update_count` 正常且无 `last_error_message`）：
```bash
curl -fsS "https://api.telegram.org/bot${TG_BOT_TOKEN}/getWebhookInfo"
```

### 5. 单品补货提醒（`/watch`）
- 用户在私聊里发送 `/watch 型号`，或在网站套餐详情点「用 Telegram 提醒我」订阅；`/watching` 查看，`/unwatch all` 清空。只需要 `TG_BOT_TOKEN` 与上面的 Webhook，不依赖频道配置。
- 订阅存于 `<MONITOR_STATE_DIR 或 data/state>/tg-watches.sqlite`，机器人（`resnode-radar-stats`）写入，采集器（`resnode-radar`）每轮发布后读取并私信。两个服务必须解析到同一路径；如分别配置了数据目录，用 `TG_WATCH_DB` 指定同一个文件。
- 订阅搜索和直达链接只接受监控范围内、有稳定编号的 VPS 套餐。按卡片位置编号的套餐和第三方 Reader 快照不提供订阅。库存核验时间未知或距今超过 30 分钟时，机器人显示「库存待核验」。套餐换号按订阅时读取的目录版本迁移，仅在缺少版本时以发布时间为界。订阅前的事件不会补发，已在新编号上取消的订阅不会被恢复。
- 提醒先入库排队，Telegram 确认后才算送达。被 Telegram 明确拒绝的下轮重试，发送前按当前库存与报价重新核对，第三方快照不作为补货依据，超过 2 小时作废。应答丢失、网关错误或领取后进程退出时只再试一次，最多重复一条。同一套餐一小时内最多提醒一次。私信触发 429 时按 `retry_after` 暂停，期间频道播报和管理员日报也顺延。
- 每个会话保存所订套餐、名称、目录版本时间与订阅时间。提醒记录包含公开异动内容、状态、次数与时间，未发送的保留约 3 小时，已发送的约 24 小时。每个套餐最近一条指令和最近一次「全部取消」的编号、时间及取消标记保留约 48 小时，即使当时没有订阅。取消订阅会立即删除该套餐的提醒记录。到期数据在下一轮采集时清理，所以采集停着时会多留一段时间。不要提交、下载或公开此文件。用户拉黑机器人后，其订阅会在下次发送时自动删除。

---

## 二、2 分钟上传微信交流群二维码（静态持久化目录）

前端社群弹窗默认展示 **Telegram 频道/讨论大群 + 微信技术交流群（当前主群单码直进）** 双栏卡片，避免开站初期直接铺开多群按钮分散成员。备用群二维码存放于 `apps/web/public/community/wechat-group-1.png` ～ `wechat-group-9.png`（配合同目录 `wechat-qr-meta.json` 校验 sha256 与 7 天有效期），当 1 群满员时只需在生产 VPS 持久化目录 `/var/lib/resnode-radar/data/community/config.json` 热切至下一群（无需重新构建）：

1. 在生产 VPS 创建社区资源目录：
   ```bash
   sudo mkdir -p /var/lib/resnode-radar/data/community
   sudo chown -R resnode-radar:resnode-radar /var/lib/resnode-radar/data/community
   ```
2. **热更换微信二维码必须同步上传匹配的 `wechat-qr-meta.json`**：
   公开日报巡检脚本（`scripts/community-ops-maintain.mjs`）会校验当前生效目录中每张 PNG 的 `sha256`、`exportedAt` 与 `expiresAt`；如果只上传 PNG 而遗漏或未更新 `wechat-qr-meta.json`，预检会拦截公开日报播报。先一并上传新 PNG 与更新后的 `wechat-qr-meta.json`，再切换 `config.json`：
   ```bash
   scp ./wechat-group-*.png ./wechat-qr-meta.json root@vpsld.com:/var/lib/resnode-radar/data/community/
   ```
   上传并更新 `/var/lib/resnode-radar/data/community/config.json` 后，在服务器执行预检确认全部槽位通过：
   ```bash
   node scripts/community-ops-maintain.mjs
   ```
3. **国内群防封红线提醒**：微信群公告务必置顶本站合规公约——*“本群仅限海外云服务器硬件跑分、建站架构与正规 Linux 运维交流，严禁发送任何违规软件截图或敏感词，违者秒踢”*。

---

## 三、3 分钟运行 `aff:scan` 与 `aff:assist` 半自动拿码配佣金

为了兼顾高转化与零隐私泄漏（绝不在代码库明文存储个人邮箱、手机号或商家后台密码），项目内置了联盟链接扫描、运行时覆盖热加载与目录晋升流程：

1. **一键扫描全站头部商家 Affiliate 状态与面板类型**：
   ```bash
   npm run aff:scan
   ```
   该命令会自动列出 `AFFILIATE_PROFILES` 中头部高转化商家（如搬瓦工 `bwh`、DMIT `dmit`、丽萨主机 `lisahost`、绿云 `greencloud`、RackNerd `racknerd`、V.PS `vps`、斯巴达 `spartan`、咸鱼云 `saltyfish`、RFCHOST `rfc`、ZgoCloud `zgovps` 等）的注册地址、联盟后台入口（通常为 `/affiliates.php`）、参数名（`aff` 或 `affid`）以及当前是否已填妥 `affId` 和 `promoCode`。
2. **启动半自动拿码助手逐家补齐 `affId`（自动写入运行时覆盖文件）**：
   先通过 `--email`、`AFFILIATE_CONTACT_EMAIL` 环境变量或本地未入库文件 `.local/affiliate-profile.json` 提供联系邮箱，再启动助手：
   ```bash
   AFFILIATE_CONTACT_EMAIL="ops@example.com" npm run aff:assist
   ```
   按终端引导依次打开各家官方 `affiliates.php` 页面激活推广账户（WHMCS 面板点击 *Activate Affiliate Account* 即可秒拿纯数字 `aff=XXXX`）。助手仅在核验跳转后的最终页面仍属于该商家官方 HTTPS 域名后才会填充凭证，提取结果默认保存至运行时覆盖文件 **`data/community/affiliate-overrides.json`**（或环境变量 `AFFILIATE_OVERRIDES_PATH` 指定路径）。
   - **VPS 运行时热加载**：`apps/server/src/server.js` 会自动监听并加载 `data/community/affiliate-overrides.json`（或 `AFFILIATE_OVERRIDES_PATH`），保存后 `/go/:providerId` 跳转立即生效，无需重启；`scripts/build-seo-pages.mjs` 构建静态 SEO 与 GEO 产物时也会自动读取该覆盖文件。
   - **晋升至正式源码目录（Cloudflare Worker & 长期固化）**：如需将已核验的覆盖条目同步写入 `packages/contracts/src/affiliates-catalog.js`，执行 `--sync-catalog`：
     ```bash
     # 单独配置某家并同步写入契约目录
     node scripts/affiliate-helper.mjs --set bwh --aff 86216 --param aff --sync-catalog

     # 或将 data/community/affiliate-overrides.json 全部条目批量同步至 affiliates-catalog.js
     node scripts/affiliate-helper.mjs --sync-catalog
     ```
3. **验证安全跳转与优惠码展示**：
   - 构建后访问 `/vps/bwh/`、`/vps/lisahost/` 检查折扣码徽章（如 `BWHCGLUKKB`、`TS-CBP205DQJE`）与一键复制按钮是否正常显示。
   - 点击「去订购 →」验证 `/go/<providerId>?...&src=seo` 是否正确校验白名单域名并自动拼接 `?aff=<你的ID>` 302 跳转至商家官方购物车。

---

## 四、2 分钟打通 Google Search Console、Bing IndexNow 与 GEO 验证

### 1. 生成 IndexNow 密钥、编译并部署验证文件
```bash
# 生成 32 位十六进制 IndexNow 专属密钥（保存进 /etc/default/resnode-radar 长期复用）
export INDEXNOW_KEY="$(openssl rand -hex 16)"
export SITE_URL="https://vpsld.com/"

# 编译生产包（自动生成 121个/vps/*、22个/topic/*、12个/vs/*、/en/*、llms.txt、sitemap.xml 及 ${INDEXNOW_KEY}.txt）
npm run build:vps
```
本地可用 `INDEXNOW_KEY="$INDEXNOW_KEY" npm run serve:static` 预览并验证 `http://127.0.0.1:4173/${INDEXNOW_KEY}.txt` 返回 `200 OK`。随后**先将本次 `dist/` 产物发布上线至生产域名 `https://vpsld.com/`**。

### 2. 先校验线上公网密钥文件可达，再执行 Dry-Run 与正式推送（直达 Bing / Copilot / Yandex）
IndexNow 协议要求规范域名根路径必须已公网可访问 `${INDEXNOW_KEY}.txt` 且内容与密钥完全一致，**务必先完成线上 GET 与内容核验再发起正式提交**：
```bash
# 第一步：确认公网已成功发布且内容严格匹配 INDEXNOW_KEY
test "$(curl -fsSL "https://vpsld.com/${INDEXNOW_KEY}.txt" | tr -d '\r\n')" = "$INDEXNOW_KEY" \
  && echo "IndexNow key verified on https://vpsld.com/"

# 第二步：Dry-Run 预览即将推送的 index,follow URL 总数、批次数与 JSON 载荷（自动优先读取实时巡检生成的 data/seo/sitemap.xml，其次回退 dist/sitemap.xml）
INDEXNOW_KEY="$INDEXNOW_KEY" SITE_URL="https://vpsld.com/" npm run seo:indexnow -- --dry-run

# 第三步：公网密钥验证无误后，正式推送至 https://api.indexnow.org/indexnow（返回 HTTP 200/202 即成功）
INDEXNOW_KEY="$INDEXNOW_KEY" SITE_URL="https://vpsld.com/" npm run seo:indexnow
```

### 3. 提交 Google Search Console (GSC)
1. 登录 [Google Search Console](https://search.google.com/search-console)，选择 **网域（Domain）资源** 输入 `vpsld.com`，在 Cloudflare DNS 添加 TXT 记录一键验证。
2. 进入左侧 **站点地图（Sitemaps）**，输入 `https://vpsld.com/sitemap.xml` 点击提交。
   - **预期状态**：仅包含 `index, follow` 的高信噪比页面（首页 + 有核验套餐的商家页 + 有现货的专题页 + 12 个横评页 + 英文页），草稿评测页与 0 套餐受阻商家均已被 Thin-Content Guard 自动排除，绝不污染索引质量！
3. 使用 GSC 顶部「网址检查」手动请求编入索引以下 5 个核心枢纽页，加速全站内链爬虫扩散：
   - `https://vpsld.com/`
   - `https://vpsld.com/topic/us-isp-vps/`
   - `https://vpsld.com/topic/cn2-gia-vps/`
   - `https://vpsld.com/vs/dmit-vs-bwh/`
   - `https://vpsld.com/en/`

### 4. 在线巡检 GEO（AI 搜索引擎可读性）
部署完成后，在终端执行以下 3 条 `curl` 自检，确保全部返回 `200 OK`：
```bash
curl -I https://vpsld.com/llms.txt
curl -I https://vpsld.com/llms-full.txt
curl -s https://vpsld.com/robots.txt | grep -E "GPTBot|PerplexityBot|ClaudeBot|Sitemap"
```
随后可在 Perplexity 或开启联网搜索的 ChatGPT 中直接提问：*`根据 vpsld.com/llms-full.txt 列出当前有现货的美国双ISP住宅VPS和搬瓦工优惠码`*，验证真实数据即时召回效果！
