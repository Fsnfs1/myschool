# Google Sheet 三分页表头规格 (`docs/SHEET_SCHEMA.md`)

本系统严格遵守 `mathplatform` 三通道架构：Google Form `formResponse` 直接写入 `Form_Responses`，Google Apps Script (`gas/Code.gs`) 仅承担极低频通道 2 传图与通道 3 读分。

---

## 分页 1：`Form_Responses`（由 Google Form 自动写入，Gemini 回写批改列）

| 列名 | 来源 | 说明 |
| --- | --- | --- |
| `Timestamp` | Google Form 自动 | 表单提交时间戳 |
| `classID` | `entry.36224366` | 系统/班级标识（如 `小学刷题系统`） |
| `studentID` | `entry.600557645` | 学生标识（如 `USER01`） |
| `dateID` | `entry.1143025062` | 微批标识 `V2_BATCH_<examId>_<seqStart>_<seqEnd>` |
| `score` | `entry.330929545` | HMAC-SHA256 签名后的 JSON 批次负载（含 `events[]` 与 `sig`） |
| `attempt_uid` | 展开列 / 公式 | 主观题唯一作答 ID（`ATT_...`） |
| `question_id` | 展开列 / 公式 | 题库唯一编号（如 `P04-G4U-CN-0078`） |
| `drive_file_id` | 通道 2 可选 | 手写拍照题关联的 Google Drive 文件 ID |
| `status` | 默认 `PENDING` / Gemini 写 `DONE` | 仅包含 `PENDING` 与 `DONE` 两种异步批改状态 |
| `total_score` | Gemini 批改回写 | 总分（`0–100`） |
| `rubric_scores` | Gemini 批改回写 | JSON 字符串，如 `{"要点完整度":38,"表达清晰度":28,"规范与书写":26}` |
| `comment` | Gemini 批改回写 | 面向四年级学生的简明批改评语 |
| `step_by_step_explanation` | Gemini 批改回写 | JSON 数组字符串，供游戏后弹窗一步步展示讲解 `[{"step":1,"title":"...","content":"...","analogy":"..."}]` |
| `explanation_detail_level` | Gemini 批改回写 | 自适应详细度判定（`ultra_detailed` / `detailed` / `standard` / `concise`） |
| `needs_more_detail` | Gemini 批改回写 | 布尔值：根据同类题 1–5 分量表判断是否需要更详细讲解 |
| `needs_new_analogy` | Gemini 批改回写 | 布尔值：根据同类题 1–5 分量表判断是否需要更换生活比喻形式讲解 |
| `analogy_theme` | Gemini 批改回写 | 本次使用的生活比喻主题关键词（供下次同类题避免重复旧比喻） |
| `confidence` | Gemini 批改回写 | 置信度（`0.00–1.00`，低于 `0.70` 标记人工复核） |
| `graded_at` | Gemini 批改回写 | ISO 8601 批改时间 |

> 注：前端提交主观题（`action: "question_attempt"`, `status: "PENDING"`）时，会在 `score` 批次 JSON 内自动打包 `grading_rubric_pack`、`similar_comprehension_scale`（同类/相似/相近题 1–5 分听懂量表）与 `adaptive_explanation_prompt`；学生在游戏后弹窗看完一步步讲解并打 1–5 分封存时，会以 `action: "subjective_comprehension_archive"` 事件 POST 到 Google Form。

---

## 分页 2：`Rubric_Bank`（由 `exports/Rubric_Bank.csv` 导入，共 613 道主观题）

| 列名 | 说明 |
| --- | --- |
| `question_id` | 题目唯一 ID（关联 `Form_Responses.question_id`） |
| `subject` | 学科（语文 / 数学） |
| `grade` | 年级 |
| `primary_kp` | 主知识点 `knowledge_points[0]` |
| `triage_tier` | 含图三层分流标记（`text_native` / `text_converted` / `jsxgraph_geometry` / `photo_or_self_eval`） |
| `stem` | 题干全文 |
| `reference_answer` | 标准参考答案 |
| `ref_images` | 参考图路径（如有） |
| `total_points` | 满分（默认 `100`） |
| `dim1_name` / `dim1_weight` / `dim1_criteria` | 评分维度 1 |
| `dim2_name` / `dim2_weight` / `dim2_criteria` | 评分维度 2 |
| `dim3_name` / `dim3_weight` / `dim3_criteria` | 评分维度 3 |
| `grading_bundle_json` | 完整 `llm_grading_bundle` JSON |

---

## 分页 3：`Student_State`（学生周度汇总与周期参数标定）

| 列名 | 说明 |
| --- | --- |
| `sid` | 学生唯一键（`小学刷题系统_USER01`） |
| `theta` | 最新综合能力阶梯值（`1.00–4.00`） |
| `total_answered` | 累计有效作答题数 |
| `accuracy_pct` | 累计客观题正确率（%） |
| `weak_kps_json` | 当前 BKT 掌握度最低的 Top 5 知识点 |
| `cognitive_gaps_json` | 周期复盘：`cognitive_level` 与 `std_type` 落差分析 |
| `weekly_report_md` | Gemini 周期定时任务生成的家长/学生周报 |
| `updated_at` | 最近更新时间戳 |
