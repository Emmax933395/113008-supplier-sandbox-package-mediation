# 产线维护包的操作范围校验与停用补偿

本地资料供登记核对使用。姓名、机构、设备、工作负载与证据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `packages.json` 存放维护包签发、设备类别及声明动作。
- `windows.json` 存放维修工单授权和设备归属。
- `states.json` 存放合成设备状态代次和其他工单事实。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 合成维护演练

`mediation.cjs` 只操作 `--state` 目录下的 `ledger.json`，不修改 `records/` 中登记的原始资料，也不连接任何真实设备。设备记录若含 `address`、`endpoint`、`serial` 等寻址字段会被拒绝装载。账本写明 `simulated_effects: true`、`connected: false`，遇到其他值会拒绝继续。

```sh
npm run sandbox -- show --job job-a --at 49
npm run sandbox -- apply --job job-a --target eq-e --action set-cal-mode --at 40
npm run sandbox -- verify --job job-a --change chg-0001 --at 45
npm run sandbox -- revoke --job job-a --at 49
npm run sandbox -- check --job job-a --change chg-0001 --at 50
npm run sandbox -- compensate --job job-a --change chg-0001 --at 55
```

`--state` 默认为项目下的 `.sandbox-state/`（已被忽略）；演练请使用临时目录，例如 `npm run sandbox -- --state /tmp/rehearsal apply ...`。

准入逐项核对来源维护包、设备类别、工单区域、工单批准动作和有效窗口。`inspect`、`read-status`、`diagnose` 视为只读；其余动作需要状态修改授权，只读工单不能扩权。窗口为 `[开始, 结束)`，结束分钟不再有效。区域进入 `production-priority` 后，原工单不能在该区开始新的修改，需要新工单按范围核准。

`show` 的每项变更给出 `ownership` 与 `needs`：

- `ownership`：`ours`（仍归本工单）、`other-job`、`superseded`（已被合法替换）、`unattributed`（来源不明）、`released`（已恢复或关闭）。
- `needs`：`none`、`check`（只读复核）、`compensation`（已复核、可持新工单批准补偿）、`read-only`（只允许只读核查）、`withdraw`（紧急生产前尚未开始，应撤下）。

撤销顺序：先撤下所有未开始的变更；已应用但未复核的不能立即恢复旧态，转为待补偿；已复核的按写入代次从新到旧恢复。若设备状态在本工单写入后又被另一工单合法替换，或出现来源不明的外部代次，该变更标记为 `superseded`/`unattributed`，只允许只读核查，不能用本次撤销回滚。窗口结束后撤销或补偿都会被拒绝，需由新工单重新核准；`show` 仍可只读查看跨工单的待查/补偿项，其他区域不受影响。

`states.json` 中带 `device` 的记录是外部事实：`at`/`completed_at` 按实际发生分钟比较，代次与账本写入不同即视为后续外部状态。只读动作只记录尝试，不改变目标代次；所有被拒绝的尝试都记录在 `show` 的 `attempts` 中。

