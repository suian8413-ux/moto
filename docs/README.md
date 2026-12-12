# Mote 文档导航

本目录按文档的**权威范围和维护生命周期**组织。核心产品与系统契约保留在 `docs/` 根目录，便于所有开发者稳定引用；工程参考、工作流程和阶段交接集中在 `docs/engineering/`。

## 权威规范

按以下顺序阅读。发生冲突时，优先级靠前的规范决定对应语义；实际源码、锁定依赖和可复现验证用于确认当前实现事实。

1. [PRODUCT.md](PRODUCT.md)：产品定位、用户行为和体验契约。
2. [DESIGN.md](DESIGN.md)：领域身份、业务操作、Agent、任务、信源和 Inspector 契约。
3. [DEVELOPMENT.md](DEVELOPMENT.md)：技术选择、实施顺序和可执行验收。

修改用户体验时更新产品规范；修改数据身份或业务语义时更新设计规范；修改实施策略或验收时更新开发规范。其他文档只能引用或补充这些规范，不能复制出第二套规则。

当前自主探索到高价值呈现的阅读入口：产品结果见 [PRODUCT §2.4](PRODUCT.md#24-怎样才算深度搜索和有价值的发现)；交接与提交语义见 DESIGN §3.1、§5、§7.1、§9；本轮范围/接线顺序见 DEVELOPMENT §5.4，可执行用例见 §11 的 T23–T27。当前代码与验证缺口看 [HANDOFF](engineering/HANDOFF.md)。这些是现有文档内的职责划分，不新增规范或另一套任务清单。

## 工程维护文档

- [ENGINEERING_KNOWLEDGE.md](engineering/ENGINEERING_KNOWLEDGE.md)：经过验证、值得跨任务复用的工程事实与源码入口。注明日期和适用范围；可能变化的内容回到代码、环境或官方资料复核。
- [DEVELOPMENT_SOP.md](engineering/DEVELOPMENT_SOP.md)：可按任务规模裁剪的接手与交付建议，不是额外验收门槛。
- [HANDOFF.md](engineering/HANDOFF.md)：当前阶段、最近验证证据和下一步。只保留有助于交接的近期状态，完成后及时替换或精简。
- [EXPLORATION_QUALITY_AND_EVOLUTION.md](engineering/EXPLORATION_QUALITY_AND_EVOLUTION.md)：基于当前代码、运行证据和外部研究的独立设计分析与演进建议；供理解和规划，不覆盖权威规范或最新交接事实。

## 目录与维护约定

```text
docs/
  README.md                 # 文档导航与维护约定
  PRODUCT.md                # 稳定的产品权威
  DESIGN.md                 # 稳定的领域/系统权威
  DEVELOPMENT.md            # 稳定的实施/验收权威
  engineering/              # 易变化的工程参考与阶段交接
```

- 新文档先确定唯一读者、维护者和权威范围，再决定是否需要新文件或子目录；短期笔记优先更新现有交接，不为每个任务新建文档。
- 只有当同一类别积累到难以导航时才继续细分目录。不要预建空目录，也不要按文件格式或想象中的未来功能分层。
- 文档应链接权威出处，避免重复摘录长段规范。若重复内容确有必要，明确标注其为摘要并指回权威章节。
- 新增、移动或重命名文档时，同步更新 `AGENTS.md`、本页、README 及仓库内所有引用；使用相对 Markdown 链接，移动后检查链接目标。
- 归档只用于已失效但仍有追溯价值的材料，并明确标记为历史；当前规范和当前进度不得藏在归档目录中。
