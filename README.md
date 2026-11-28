# 闭馆演示区的离线身份许可与换厅交接

`lab/` 提供本地资料接口，`data/` 保存各来源的合成记录。运行使用 Linux 和 Node.js 22。资料不含真实客户账户或联系方式。服务器只监听回环地址，默认端口为 4190，可通过 `PORT` 修改。设置 `LAB_PORT` 时优先使用它。`GET /health` 检查资料服务是否已就绪。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm start
```

`npm test` 核对资料接口、合成签名以及适用的身份提供方交互。`GET /sources` 查询可用资料源。`GET /sources/{id}/key` 返回该次服务实例的公开 JWK，`GET /sources/{id}/records` 返回全部登记记录，附加记录编号可查询单条。编号的作用范围是资料源。响应是以数组封装的签认数据，`payload` 是含 `issuer` 的原始 JSON 的 Base64URL 编码，`signature` 是对 `payload` 的 ASCII 字节作的 Ed25519 签名。资料服务不接受写入。给出的时刻使用 UTC，时刻字段按各自来源解释。资料服务重启会更新演练密钥。

开放持有证明的来源列在 `/sources` 的 `actions` 中。`POST /sources/{id}/proof` 接收 `challenge` 和 `context` 两个字符串，返回该演练身份对这两个值的签认。有 `userVerified` 的来源固定返回自身记录的用户验证结论。请求方负责提供本次交互的挑战与上下文。此接口仅用于模拟演练方已有凭据，不接触真实认证器。

## 资料来源

- `roster`。采购团报名、代表及公钥登记。`event` 是闭门场次，`group` 是独立采购团，`holder` 是报名方名册中的人。相同 `display` 可以属于不同的人。`effectiveAt` 表示报名方签认何时生效。
- `venue`。场务排期与通行窗口。`gate` 识别可独立验真的厅口，`windowEnd` 是该次离线窗口结束时刻（不含）。`proposedGate` 表示场务请求的新厅，而非成功换厅回执。
- `gate-a`。原厅终端的报文。`window` 对应原排期，`at` 是动作时刻，`observedAt` 是台账收到报文的时刻。`admitted` 标识该原许可的成功使用。`closed` 的 `counterThrough` 表示终端已保存到该操作序号。`settled` 是终端对指定许可提交的最终消费事实。
- `gate-b`。备选厅口的终端清册及接班请求。`gate` 是终端固定名。
- `holder-a`。第一代表的公开凭据登记，私密材料只供本地演练签署即时挑战。
- `holder-b`。替换代表的公开凭据登记。
- `holder-c`。同名外团代表的公开凭据登记。
