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
   restock - 查看最新补货与降价现货
   isp - 查看在售美/英/台双ISP真家宽
   cn2 - 查看CN2 GIA / 9929 / CMIN2优化现货
   promo - 获取主流商家常驻循环优惠码
   ```

### 2. 创建公开频道 `@vpsld_radar` 并关联 Topics 讨论群 `@vpsld_chat`
1. 新建**公开频道（Public Channel）**，设置链接为 `t.me/vpsld_radar`（即 **`TG_CHANNEL_ID=@vpsld_radar`**）。
2. 新建**公开群组（Public Supergroup）**，设置链接为 `t.me/vpsld_chat`，在群组设置中开启 **Topics（话题模式）**，创建以下 4 个核心分区（与前端社群抽屉一一对应）：
   - `🔥 补货与降价热议`
   - `🏠 真家宽 / 双ISP 核验`
   - `⚡ CN2 / 9929 / CMIN2 回国线`
   - `💬 跨境运维吹水避坑`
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

---

## 二、2 分钟上传微信交流群二维码（静态持久化目录）

前端社群弹窗默认展示 **Telegram 频道/讨论大群 + 微信合规运维交流群** 双栏卡片，并从持久化共享数据目录读取 `/data/community/wechat-qr.svg`（或 `.png`），发版回滚均不会丢失：

1. 在生产 VPS 创建社区资源目录：
   ```bash
   sudo mkdir -p /var/lib/resnode-radar/data/community
   sudo chown -R resnode-radar:resnode-radar /var/lib/resnode-radar/data/community
   ```
2. 将你的站长微信号二维码（加好友拉群最防封，避免群活码每 7 天过期！）上传至该目录：
   ```bash
   scp ./my-wechat-qr.svg root@vpsld.com:/var/lib/resnode-radar/data/community/wechat-qr.svg
   ```
3. **国内群防封红线提醒**：微信群公告务必置顶本站合规公约——*“本群仅限跨境电商网络基础设施、海外服务器硬件跑分与正规 Linux 建站运维交流，严禁发送任何违规翻墙软件截图或敏感词，违者秒踢”*。

---

## 三、3 分钟运行 `aff:scan` 与 `aff:assist` 半自动拿码配佣金

为了兼顾高转化与零隐私泄漏（绝不在代码库明文存储商家后台密码），项目内置了联盟链接扫描与辅助登记流：

1. **一键扫描全站头部商家 Affiliate 状态与面板类型**：
   ```bash
   npm run aff:scan
   ```
   该命令会自动列出 `AFFILIATE_PROFILES` 中头部高转化商家（如搬瓦工 `bwh`、DMIT `dmit`、丽萨主机 `lisahost`、绿云 `greencloud`、RackNerd `racknerd`、V.PS `vps`、斯巴达 `spartan`、咸鱼云 `saltyfish`、RFCHOST `rfc`、ZgoCloud `zgovps` 等）的注册地址、联盟后台入口（通常为 `/affiliates.php`）、参数名（`aff` 或 `affid`）以及当前是否已填妥 `affId` 和 `promoCode`。
2. **启动半自动拿码助手逐家补齐 `affId`**：
   ```bash
   npm run aff:assist
   ```
   按终端引导依次打开各家官方 `affiliates.php` 页面激活推广账户（WHMCS 面板点击 *Activate Affiliate Account* 即可秒拿纯数字 `aff=XXXX`），将拿到的纯数字 ID 填入本地覆盖配置或契约目录。
3. **验证安全跳转与优惠码展示**：
   - 构建后访问 `/vps/bwh/`、`/vps/lisahost/` 检查折扣码徽章（如 `BWHCGLUKKB`、`TS-CBP205DQJE`）与一键复制按钮是否正常显示。
   - 点击「去订购 →」验证 `/go/<providerId>?...&src=seo` 是否正确校验白名单域名并自动拼接 `?aff=<你的ID>` 302 跳转至商家官方购物车。

---

## 四、2 分钟打通 Google Search Console、Bing IndexNow 与 GEO 验证

### 1. 生成 IndexNow 密钥并全量编译静态 pSEO + GEO 产物
```bash
# 生成 32 位十六进制 IndexNow 专属密钥（保存进 /etc/default/resnode-radar 长期复用）
export INDEXNOW_KEY="$(openssl rand -hex 16)"
export SITE_URL="https://vpsld.com/"

# 编译生产包（自动生成 121个/vps/*、22个/topic/*、12个/vs/*、/en/*、llms.txt、sitemap.xml 及 ${INDEXNOW_KEY}.txt）
npm run build:vps
```

### 2. 先做 Dry-Run 预览，再一键秒推 IndexNow（直达 Bing / Copilot / Yandex）
```bash
# 预览即将推送的 index,follow URL 总数与 JSON 载荷
npm run seo:indexnow -- --dry-run

# 确认无误后正式推送至 https://api.indexnow.org/indexnow（返回 HTTP 200/202 即成功）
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
