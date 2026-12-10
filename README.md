# 地方志多媒体引文校勘台

面向使用合成资料的社区书稿编校。接收逐版签发的条目、文字段落和素材引文，提供排版可用、备用素材可用和待核查等结果。所有输入为本地文件。

## 输入

- 来件清单的 sources 记录唯一 id、清单目录内相对路径 file。可选图层清单 layers 以同样格式登记一份层叠对照资料。
- 来件使用 UTF-8。条目标签 article 有 id、revision、received 和 publisher。后续版的 previous 填前版从开标签到闭标签的原始字节 SHA-256。结构错误退回对应文件，其它清单文件仍可受理。
- 段落标签 passage 有 id 和 lang，只含文本，支持 amp、lt、gt、quot、apos 五种预定义实体。
- 自闭合 cite 声明 passage、半开文字坐标 from 和 to、首选 media、可选 alternate，以及半开媒体时间 start 和 stop。文字坐标按 Unicode 码点计数。来件原始范围按字节计数。可选 place、side（north/south/east/west）与 region 标明正文引用的巷口和方位。
- 素材目录含 book、ownership 和 media。素材登记 id、languages、duration、received、可选 withdrawn 及可用区间 available。窗口允许合并相邻区间。引文需同语种且全程可用。文字声明相互重叠时暂停争议引文。重复来件与冲突正文分别登记。可选 maps 列出两幅底图的 id。

## 使用

依赖准备好后执行 npm run build，再用 npm run desk -- --help 查看各命令字段。preview 预览，issue 保存不可覆盖的版面审核档，verify 从同一份清单和目录复算。trace 复核具体来件字节，compare 比较两期的条目，explain 展开来件和选材变化。

desk 列出编辑待办和可用引文。bundle 按实际需用素材的 ID 核对文件和可交付容量。同一份素材只占用一次预算。资产清单 assets 每项含 id、file、字节 length、SHA-256 hash。verify-bundle 以同一签发稿和资产清单重算分发清单。

npm test 执行全部测试。npm run acceptance 取合成来件签发两个期次，复验素材选择及原件。

## 图层对照

图层清单的每份资料是 atlas 标记的叠层说明：atlas 有 map 和 region，scope 列出实际核对过的 sides，anchor 给出该区域内可辨认的巷口（place）、方位 side 与网格 x、y。同一底图、同一 region 的 scope 与 anchor 才互相成证；相邻区域、另一幅底图或尚未送完的资料都不能替这处巷口作保。扫描分块方式不影响结果，区块与标注各自保留原始字节指纹。

preview 与 issue 可带 --layers。带方位和 region 的正文引用会在结果里附 reference：两幅底图都在可确认覆盖内定位到同一巷口时才 confirmed，两图才共同采用；否则引用留待核，不进 desk 的排版清单。layer-check 以同一签发稿、图层清单和对照表复算引用能否在两幅图上可靠找到，issue-layer-check 与 verify-layer-check 保存和复算该结论。

check-pages 对含图层定位的引文还核对打样所记的图层原件：map、source、区块 checksum 与标注 mark 及网格 x、y 都必须与签发时采纳的原件一致。拿错图层即使印着相同坐标数字也判为 wrong_layer。

## 排版与巡展

check-pages 校验纸本打样的 panel 和原档中的文章、版次、引文和所选素材。打样文件版本为 gazette-pages/1，带 book、report 摘要及 proofs，每条含 article、revision、passage、from、to、page、panel、medium、checkedAt。对同一签发稿，冲突页、旧版说明和候选素材调换分别登记。

errata 接收 gazette-errata/1 格式的独立纠误通知和编辑复核。只接受与签发档及确切原文相符的通知，不会重写存档。格式字段可在 src/errata.ts 查看。

exhibit 使用已验证的打样和媒体文件规划路线。gazette-exhibit/1 路线计划包含 programme、budget 和 routes。路线包含 id、required、pages 及可选 panels，后者逐项列出 page 和必须实际验证的 panel。先处理必需路线，直到整条路线可办才记占用；已选过的文件不重复收费。issue-exhibit、verify-exhibit 和 compare-exhibits 用于签发、复验和比较路线记录。
