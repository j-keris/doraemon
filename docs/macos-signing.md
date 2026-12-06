# macOS 自签名打包与分享安装说明

本目录的 `DevDeck-Code-Signing.cer` **仅包含公钥证书（不含私钥）**，用于本机及小范围分享时固定应用签名身份（`SHA-1: C94602CFC24D7184971E86F563F701F9145435DF`），避免每次更新重装后 macOS 重置辅助功能、屏幕录制、输入监控等权限。

---

## 一、接收者安装步骤（只需运行 App 的 Mac）

1. **导入并信任公钥证书**
   - 双击 `DevDeck-Code-Signing.cer`，导入到「钥匙串访问」。
   - 在「钥匙串访问」中双击 `DevDeck Code Signing` → 展开 **信任** → **仅将「代码签名」改为「始终信任」**（不要改 SSL 或全部用途）。
2. **安装应用**
   - 将 `Doraemon.app` 拖入 `/Applications`。
3. **首次打开（绕过 Gatekeeper 隔离提示）**
   - 自签名应用未经 Apple 公证，首次打开从网络/聊天工具下载的包可能提示「无法验证开发者 / 已损坏」。
   - 前往 **系统设置 → 隐私与安全性** 点击 **「仍要打开」**，或在终端执行：
     ```bash
     xattr -cr /Applications/Doraemon.app
     ```
4. **首次授权权限**
   - 如果此前装过未签名版本，先在 **系统设置 → 隐私与安全性**（辅助功能 / 屏幕录制 / 输入监控）里选中旧的 `Doraemon` 点 `-` 移除，再重新打开授权一次。
   - 后续只要安装同一证书签名的新版本，覆盖 `/Applications/Doraemon.app` 后权限会保留。

---

## 二、在 M1（或其他打包机）上重新打包

> ⚠️ `DevDeck-Code-Signing.cer` **仅含公钥，不能用来签名**。要保持与旧包相同的签名身份（更新不丢权限），需要把私钥迁到 M1。

1. **在原 Mac 导出 `.p12`（证书 + 私钥）**
   - 打开「钥匙串访问」→ 在「系统」钥匙串找到 `DevDeck Code Signing`（展开确认下方有专用密钥）→ 右键导出为 `.p12` 并设置强密码。
   - 通过 AirDrop 等私密方式传到 M1，**切勿提交到 Git 仓库**（`.gitignore` 已屏蔽 `*.p12`、`*.pfx`、`*.key`）。
2. **在 M1 导入并信任**
   - 双击 `.p12` 导入到 M1 的 **「登录」** 钥匙串（避免系统钥匙串频繁弹管理员授权）。
   - 双击证书 → 展开 **信任** → 将 **「代码签名」** 设为 **「始终信任」**。
   - 终端验证（应看到 `1 valid identities found` 且 SHA-1 一致）：
     ```bash
     security find-identity -v -p codesigning
     ```
3. **打包 / 安装命令**
   ```bash
   # 仅打本机架构（M1 上为 arm64）的 .app 并安装到 /Applications
   pnpm install:mac

   # 打本机架构的 .app + .dmg
   pnpm build:mac

   # 打 Intel + Apple Silicon 通用包（需先执行一次 rustup target add）
   rustup target add aarch64-apple-darwin x86_64-apple-darwin
   pnpm build:mac --target universal-apple-darwin
   ```
   - 如需改用其他证书，传入环境变量覆盖：`APPLE_SIGNING_IDENTITY="你的证书名" pnpm build:mac`。
   - 首次执行 `codesign` 如弹出钥匙串授权框，点 **「始终允许」**。
4. **校验签名（确认可保留权限）**
   ```bash
   codesign -d -r - /Applications/Doraemon.app
   codesign --verify --deep --strict --verbose=2 /Applications/Doraemon.app
   ```
   `designated =>` 中包含 `identifier "com.doraemon.toolbox"` 和 `certificate root = H"c94602cfc24d7184971e86f563f701f9145435df"`（而非 `cdhash`）即正常。

> 说明：`build:mac` 通过 `--config` 关闭了 `hardenedRuntime`，避免窗口管理通过 `osascript` 调用 `System Events` 时被拦截。若未来对外公开发布，请改用 Apple Developer ID Application 证书 + `entitlements.plist` + Apple 公证。
