# 闭馆演示区的离线身份许可与换厅交接

`lab/` 提供本地资料接口，`data/` 保存各来源的合成记录。运行使用 Linux 和 Node.js 22。资料不含真实客户账户或联系方式。服务器只监听回环地址，默认端口为 4190，可通过 `PORT` 修改。设置 `LAB_PORT` 时优先使用它。`GET /health` 检查资料服务是否已就绪。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test          # 全部测试（资料接口 + 厅口终端 + 发证台状态机 + 集成回放）
npm start         # 合成资料服务（只读）
npm run demo      # 端到端演练：换厅、代表更换、离线交接、事后对账
LAB_PORT=44190 node lab/feeds.mjs          # 先起资料服务
LAB_BASE=http://127.0.0.1:44190 CLOCK_START=2030-04-18T09:00:00Z \
  node src/service.mjs                     # 再起场务控制台（默认 4290 端口，APP_PORT 可改）
```

`npm test` 核对资料接口、合成签名以及适用的身份提供方交互。`GET /sources` 查询可用资料源。`GET /sources/{id}/key` 返回该次服务实例的公开 JWK，`GET /sources/{id}/records` 返回全部登记记录，附加记录编号可查询单条。编号的作用范围是资料源。响应是以数组封装的签认数据，`payload` 是含 `issuer` 的原始 JSON 的 Base64URL 编码，`signature` 是对 `payload` 的 ASCII 字节作的 Ed25519 签名。资料服务不接受写入。给出的时刻使用 UTC，时刻字段按各自来源解释。资料服务重启会更新演练密钥。

开放持有证明的来源列在 `/sources` 的 `actions` 中。`POST /sources/{id}/proof` 接收 `challenge` 和 `context` 两个字符串，返回该演练身份对这两个值的签认。有 `userVerified` 的来源固定返回自身记录的用户验证结论。请求方负责提供本次交互的挑战与上下文。此接口仅用于模拟演练方已有凭据，不接触真实认证器。

## 三方体系（src/）

`src/` 把报名方、发证台和厅口串起来，公开体验与闭门演示共用一套入场许可体系：

- **报名方（`registry.mjs`）**。名册记录即报名方对"代表 + 场次"的签认（`group/event/holder/key/effectiveAt/replaces`）。姓名（`display`）与报名编号只是标签，**绝不作为身份凭证**——同名可以属于不同的人，身份只认签认指向的代表凭据公钥。报名方另按当天报名凭据办理公开体验登记，该链路与闭门许可完全独立。
- **发证台 / 场务（`desk.mjs`）**。按自己的排期签发许可（`desk` 签名的信封，终端可独立核验），办理新场次、代表更换、离线交接（导出终端交接包）和事后对账。一切时刻以可推进的本地演练时钟（`clock.mjs`）为准。
- **厅口终端（`terminal.mjs`）**。离线设备。只凭它实际拿到的交接包（排期、许可、撤回、名册签认、代表公钥）判定。放行前生成一次性挑战，代表用凭据对 `{challenge, context}` 签认，终端据此核对代表对报名方登记凭据链的控制权。操作日志先落盘（fsync）再返回，**进程重开不会让同一许可重新可用**，未送达的报文也不会丢。
- **代表（`holder.mjs`）**。持本地合成凭据（lab 的 `proof` 接口）对终端挑战作答。挑战应答的 `context` 形如 `permit:{许可}|gate:{厅口}|challenge:{挑战}`，把应答绑死在该厅口、该许可、该次挑战上。

闭门放行只在**该场次指定的一台终端**上、且在**许可窗口与终端通行窗口**内完成。遇到无法证明终端身份（未装载有效交接 / 报文签名或归属不符）、无法证明时间（本地时钟早于交接时间）、无法证明许可归属（签认或代表凭据对不上）的情况，厅口给 `MANUAL` 人工处理提示，发证台把报文类问题记入 `manualPrompts`；公开体验登记照常独立开放。

## 换厅与代表更换的状态机

发证台对每份许可只信终端签认的报文，不按日历臆断：

| 状态 | 含义 |
| --- | --- |
| `active` / `revocation-pending` | 已签发 / 已请求撤回，旧端未回执 |
| `closed-unproven` | 旧端确认已停止放行，但**不等于没人进去过** |
| `expired-unknown` | 窗口已过仍无回执；**时限届满本身不能证明未使用** |
| `clear` | 证实未放行（旧端签认 `settled:null`） |
| `consumed` | 已放行（有放行回执或结算引用） |
| `conflict` | 回执矛盾（如先 `settled:null` 后又来放行回执），转人工 |

铁律：**旧端还可以独立放行时，绝不另发一份同时能用的闭门许可**。只有 `clear` 才能在有效排期内把这次机会交给新厅或新代表；`consumed` 则换厅失败并记录"旧端已放行"；其余状态一律挂起并给出具体原因（失联暂不可知 / 已停止但未证实 / 窗口已过未证实）。旧端错过有效窗口后仍可补交窗口内的通行回执，对账照常收录并标注。回执乱序、换厅请求重复（按请求编号幂等）都不影响场次现状的准确性；对账报告（`GET /desk/reconciliation`）给出每个场次的许可状态、真实放行发生在哪个厅口、未能换厅的具体原因、补交回执与人工提示。

## 场务控制台接口（src/service.mjs）

- `GET /health`，`GET /clock`，`POST /clock`（`set` 或 `advanceSeconds`，推进演练时钟）
- `POST /desk/sync` 同步名册签认与排期；`POST /desk/sessions` 新场次；`POST /desk/permits` 签发许可
- `POST /desk/handovers`（`gateKey`）导出离线交接包；`POST /desk/intake` 终端报文入库
- `POST /desk/hall-changes` 换厅请求（按 `id` 幂等）；`GET /desk/slots` 场次现状；`GET /desk/reconciliation` 事后对账；`GET /desk/manual-prompts` 人工提示
- `POST /registry/day-credentials` 签发当天报名凭据；`POST /public/register` 公开体验登记（独立受理）

厅口终端是离线设备，不挂在控制台上：演练脚本（`demo/scenario.mjs`）演示了交接包如何离线送达、报文如何延迟与乱序回传。

## 资料来源

- `roster`。采购团报名、代表及公钥登记。`event` 是闭门场次，`group` 是独立采购团，`holder` 是报名方名册中的人。相同 `display` 可以属于不同的人。`effectiveAt` 表示报名方签认何时生效。
- `venue`。场务排期与通行窗口。`gate` 识别可独立验真的厅口，`windowEnd` 是该次离线窗口结束时刻（不含）。`proposedGate` 表示场务请求的新厅，而非成功换厅回执。
- `gate-a`。原厅终端的报文。`window` 对应原排期，`at` 是动作时刻，`observedAt` 是台账收到报文的时刻。`admitted` 标识该原许可的成功使用。`closed` 的 `counterThrough` 表示终端已保存到该操作序号。`settled` 是终端对指定许可提交的最终消费事实。
- `gate-b`。备选厅口的终端清册及接班请求。`gate` 是终端固定名。
- `holder-a`。第一代表的公开凭据登记，私密材料只供本地演练签署即时挑战。
- `holder-b`。替换代表的公开凭据登记。
- `holder-c`。同名外团代表的公开凭据登记。
