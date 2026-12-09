#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Offline Question Bank Builder & 3-Tier Image Triage
Parses raw_data/master_atomic_question_bank_v3.md (3,540 items) and
raw_data/master_atomic_question_bank_v4.md (505 items) into sharded JSON files
under banks/, exports exports/Rubric_Bank.csv and exports/image_triage_manifest.csv.
"""

import csv
import json
import os
import re
from collections import Counter, defaultdict
from pathlib import Path

import yaml

BASE_DIR = Path(__file__).resolve().parent.parent
RAW_DIR = BASE_DIR / "raw_data"
BANKS_DIR = BASE_DIR / "banks"
EXPORTS_DIR = BASE_DIR / "exports"
IMAGES_DIR = BASE_DIR / "assets" / "images"

GRADE_CODE_MAP = {
    "一年级上册": "g1u",
    "一年级下册": "g1d",
    "二年级上册": "g2u",
    "二年级下册": "g2d",
    "三年级上册": "g3u",
    "三年级下册": "g3d",
    "四年级上册": "g4u",
    "四年级下册": "g4d",
    "五年级上册": "g5u",
    "五年级下册": "g5d",
    "六年级/小升初": "g6",
}

SUBJ_CODE_MAP = {
    "语文": "cn",
    "数学": "math",
}

GEOMETRY_KEYWORDS = [
    "画角",
    "画一个",
    "量出",
    "垂线",
    "垂直",
    "平行线",
    "平行",
    "平行四边形",
    "梯形",
    "高",
    "射线",
    "直线",
    "线段",
    "长方形",
    "正方形",
    "钝角",
    "锐角",
    "直角",
    "平角",
    "周角",
    "量角器",
    "三角板",
    "三角尺",
    "对称轴",
]

TEXT_CONVERT_KEYWORDS = [
    "看拼音",
    "写汉字",
    "拼音",
    "生字",
    "默写",
    "病句",
    "修改",
    "仿写",
    "竖式",
    "统计表",
    "口算",
    "填空",
]


def split_sections(block: str):
    """Split a session block by level-4 markdown headings (`#### ...`)."""
    parts = re.split(r"^####\s+(.+?)\s*$", block, flags=re.M)
    sections = {}
    for i in range(1, len(parts), 2):
        title = parts[i].strip()
        body = parts[i + 1].strip() if i + 1 < len(parts) else ""
        sections[title] = body
    return sections


def parse_options(opt_text: str):
    """Parse `- `A.` text` option lines, separating redundant distractor markers."""
    options = []
    for raw_line in opt_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        m = re.match(r"^[-*]\s*`?([A-Z])\.?`?\s*(.+)$", line)
        if m:
            key = m.group(1).strip()
            val = m.group(2).strip()
            is_redundant = False
            if "（冗余迷惑项）" in val or "(冗余迷惑项)" in val:
                is_redundant = True
                val = val.replace("（冗余迷惑项）", "").replace("(冗余迷惑项)", "").strip()
            options.append({"key": key, "text": val, "is_redundant": is_redundant})
    return options


def parse_objective_answer(ans_text: str):
    """Extract machine_key, full_answer, normalization, and accepted_variants."""
    machine_key = ""
    full_answer = ""
    normalization = ""
    accepted_variants = []

    m_mk = re.search(r"\*\*机判键\*\*[：:]\s*`([^`]*)`", ans_text)
    if m_mk:
        machine_key = m_mk.group(1).strip()
    else:
        m_mk2 = re.search(r"\*\*机判键\*\*[：:]\s*(.+)", ans_text)
        if m_mk2:
            machine_key = m_mk2.group(1).strip().strip("`")

    m_fa = re.search(r"\*\*完整答案\*\*[：:]\s*(.+)", ans_text)
    if m_fa:
        full_answer = m_fa.group(1).strip()

    m_norm = re.search(r"`normalization:\s*([^`]+)`", ans_text)
    if m_norm:
        normalization = m_norm.group(1).strip()

    m_acc = re.search(r"`accepted_variants:\s*(\[.*?\])`", ans_text)
    if m_acc:
        try:
            accepted_variants = json.loads(m_acc.group(1))
        except Exception:
            try:
                accepted_variants = yaml.safe_load(m_acc.group(1)) or []
            except Exception:
                accepted_variants = []

    if machine_key and machine_key not in accepted_variants:
        accepted_variants.insert(0, machine_key)

    return {
        "machine_key": machine_key,
        "full_answer": full_answer,
        "normalization": normalization,
        "accepted_variants": accepted_variants,
    }


def extract_image_paths(text: str):
    """Find all `assets/images/...` references inside markdown/text."""
    if not text:
        return []
    return list(dict.fromkeys(re.findall(r"assets/images/[A-Za-z0-9_.-]+\.(?:png|jpg|jpeg|webp)", text, flags=re.I)))


def build_geometry_spec(stem: str, ref_ans: str, explanation: str):
    """Generate JSXGraph geometry specification for geometry drawing questions."""
    combined = f"{stem}\n{ref_ans}\n{explanation}"
    mode = "segment_or_angle"
    target_angle = None

    m_deg = re.search(r"(\d+(?:\.\d+)?)\s*(?:°|度)", stem)
    if m_deg:
        target_angle = float(m_deg.group(1))

    if "垂线" in stem or "垂直" in stem or "画高" in stem or "高" in stem and ("梯形" in stem or "平行四边形" in stem or "三角形" in stem):
        mode = "perpendicular"
    elif "平行线" in stem or "画一条与" in stem and "平行" in stem:
        mode = "parallel"
    elif "平行四边形" in stem or "梯形" in stem or "长方形" in stem or "正方形" in stem:
        mode = "polygon"
    elif target_angle is not None or "画角" in stem or "角" in stem:
        mode = "angle"
        if target_angle is None:
            if "直角" in stem:
                target_angle = 90.0
            elif "平角" in stem:
                target_angle = 180.0
            elif "锐角" in stem:
                target_angle = 45.0
            elif "钝角" in stem:
                target_angle = 120.0
            else:
                target_angle = 60.0
    elif "射线" in stem or "直线" in stem or "线段" in stem:
        mode = "ray_segment"

    spec = {
        "mode": mode,
        "boundingBox": [-6, 6, 6, -6],
        "baseline": [[-4, 0], [4, 0]],
        "fixedPoint": [0, 3] if mode in ("perpendicular", "parallel") else [0, 0],
        "targetAngleDeg": target_angle,
        "angleTolDeg": 2.0,
        "slopeDotTol": 0.06,
        "parallelSlopeTol": 0.06,
        "autoGrade": True,
    }
    return spec


def classify_reference_image_triage(q: dict):
    """Classify questions whose reference_answer contains image(s) into 3 tiers."""
    bundle = q.get("llm_grading_bundle") or {}
    ref_ans = str(bundle.get("reference_answer") or "")
    ref_imgs = extract_image_paths(ref_ans)
    if not ref_imgs:
        return None

    source_file = str(q.get("source_file") or "")
    subject = str(q.get("subject") or "")
    stem = str(q.get("stem") or "")
    explanation = str(q.get("explanation") or "")
    kps = " ".join(q.get("knowledge_points") or [])

    # Tier 2: JSXGraph geometry parameterization (prioritize geometry drawing items)
    is_geom_source = "作圖" in source_file or "作图" in source_file
    is_stat_chart = any(k in stem + kps for k in ["条形统计图", "统计图", "统计表", "脉搏", "喜欢吃"])
    has_geom_kw = any(k in stem + kps for k in GEOMETRY_KEYWORDS)

    if subject == "数学" and (is_geom_source or has_geom_kw) and not is_stat_chart:
        return {
            "tier": "jsxgraph_geometry",
            "reason": "数学几何作图题，转为 JSXGraph 交互画板坐标/角度 100% 前端机判",
            "ref_images": ref_imgs,
            "geometry_spec": build_geometry_spec(stem, ref_ans, explanation),
        }

    # Tier 1: Text conversion / degradation
    if (
        subject == "语文"
        and any(k in source_file + stem + kps for k in TEXT_CONVERT_KEYWORDS)
    ) or (
        subject == "数学"
        and any(k in stem + kps for k in ["竖式", "统计表", "条形统计图", "填表", "计算"])
    ) or len(re.sub(r"!\[[^\]]*\]\([^)]+\)", "", ref_ans).strip()) >= 8:
        clean_text = re.sub(r"!\[[^\]]*\]\([^)]+\)", "", ref_ans).strip()
        if not clean_text and explanation:
            clean_text = explanation[:240]
        return {
            "tier": "text_converted",
            "reason": "参考答案含截图但可由文本/解析/LaTeX承载，降级为纯文本或自核对评改",
            "ref_images": ref_imgs,
            "converted_text_answer": clean_text,
        }

    # Tier 3: Photo upload (Channel 2) or reference image self-evaluation
    return {
        "tier": "photo_or_self_eval",
        "reason": "强视觉/书写工整度题，保留通道2手写拍照上传或对照参考图自评",
        "ref_images": ref_imgs,
    }


def parse_bank_file(md_path: Path, source_tag: str):
    txt = md_path.read_text(encoding="utf-8")
    blocks = re.split(r"(?=^### \[Session:\s*[^\]]+\])", txt, flags=re.M)[1:]
    items = []
    for idx, block in enumerate(blocks):
        m_hdr = re.match(r"^### \[Session:\s*([^\]]+)\]", block)
        session_id = m_hdr.group(1).strip() if m_hdr else f"{source_tag}_{idx}"

        m_yaml = re.search(r"```yaml\s*\n(.*?)\n```", block, re.S)
        if not m_yaml:
            raise ValueError(f"Missing metadata YAML in {source_tag} session {session_id}")
        meta = yaml.safe_load(m_yaml.group(1))
        sections = split_sections(block)

        stem = sections.get("题干", "")
        requirements = sections.get("题目与作答要求", "")
        opt_body = sections.get("题目与选项池", "")
        ans_body = sections.get("标准答案与判分规则", "")
        bundle_body = sections.get("LLM 评分包（llm_grading_bundle）", "")
        explanation = sections.get("解析", "")

        options = parse_options(opt_body) if opt_body else []
        answer_obj = parse_objective_answer(ans_body) if ans_body else None

        llm_bundle = None
        if bundle_body:
            m_byaml = re.search(r"```yaml\s*\n(.*?)\n```", bundle_body, re.S)
            if m_byaml:
                loaded = yaml.safe_load(m_byaml.group(1))
                llm_bundle = loaded.get("llm_grading_bundle", loaded) if isinstance(loaded, dict) else None

        q = {
            "question_id": str(meta.get("question_id") or session_id),
            "legacy_id": meta.get("legacy_id"),
            "bank_version": source_tag,
            "source_file": meta.get("source_file", ""),
            "source_origin": meta.get("source_origin", ""),
            "subject": meta.get("subject", ""),
            "grade": meta.get("grade", ""),
            "knowledge_points": meta.get("knowledge_points") or [],
            "difficulty": meta.get("difficulty", "L1-基础"),
            "discrimination": meta.get("discrimination", "中"),
            "cognitive_level": meta.get("cognitive_level", "理解"),
            "answer_complexity": meta.get("answer_complexity", "简单"),
            "is_objective": bool(meta.get("is_objective", False)),
            "is_subjective": bool(meta.get("is_subjective", False)),
            "std_type": meta.get("std_type", "single_choice"),
            "input_protocol": meta.get("input_protocol", "single_key_A-D"),
            "has_media_dependency": bool(meta.get("has_media_dependency", False)),
            "media_files": meta.get("media_files") or [],
            "est_seconds": int(meta.get("est_seconds") or 45),
            "variant_group": str(meta.get("variant_group") or ""),
            "stem": stem,
            "requirements": requirements,
            "options": options,
            "answer": answer_obj,
            "llm_grading_bundle": llm_bundle,
            "explanation": explanation,
        }

        # Collect all image paths in stem/media_files/bundle
        all_imgs = set(q["media_files"])
        all_imgs.update(extract_image_paths(stem))
        all_imgs.update(extract_image_paths(explanation))
        if llm_bundle:
            all_imgs.update(extract_image_paths(str(llm_bundle.get("reference_answer") or "")))
        q["all_images"] = sorted(all_imgs)

        # 3-Tier Triage for reference_answer images (and also geometry items without ref img if from作图)
        triage = classify_reference_image_triage(q)
        if not triage and q["std_type"] == "llm_subjective" and q["subject"] == "数学":
            if "作圖" in str(q["source_file"]) or "作图" in str(q["source_file"]):
                triage = {
                    "tier": "jsxgraph_geometry",
                    "reason": "数学作图专题题，启用 JSXGraph 前端交互画板",
                    "ref_images": [],
                    "geometry_spec": build_geometry_spec(stem, "", explanation),
                }
        if triage:
            q["triage_tier"] = triage["tier"]
            q["triage_reason"] = triage["reason"]
            q["ref_images"] = triage.get("ref_images", [])
            if "geometry_spec" in triage:
                q["geometry_spec"] = triage["geometry_spec"]
            if "converted_text_answer" in triage:
                q["converted_text_answer"] = triage["converted_text_answer"]
        else:
            q["triage_tier"] = None

        items.append(q)
    return items


def main():
    BANKS_DIR.mkdir(parents=True, exist_ok=True)
    EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

    v3_items = parse_bank_file(RAW_DIR / "master_atomic_question_bank_v3.md", "v3")
    v4_items = parse_bank_file(RAW_DIR / "master_atomic_question_bank_v4.md", "v4")
    raw_all_items = v3_items + v4_items

    # Filter out broken placeholder stems that have no attached images
    all_items = []
    excluded_broken = []
    for q in raw_all_items:
        stem_clean = re.sub(r"\s+", "", q.get("stem") or "")
        has_img = bool(q.get("all_images")) or bool(q.get("media_files"))
        if (("请结合下方图片作答" in stem_clean or len(stem_clean) < 4) and not has_img):
            excluded_broken.append({
                "question_id": q["question_id"],
                "std_type": q["std_type"],
                "grade": q["grade"],
                "subject": q["subject"],
                "stem": q.get("stem", ""),
            })
            continue
        all_items.append(q)

    (EXPORTS_DIR / "excluded_broken_stems.json").write_text(
        json.dumps({"count": len(excluded_broken), "items": excluded_broken}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    # Verify image existence
    missing_images = []
    for q in all_items:
        for rel in q.get("all_images", []):
            fname = os.path.basename(rel)
            if not (IMAGES_DIR / fname).exists():
                missing_images.append((q["question_id"], rel))

    # Shard by (grade, subject)
    shards = defaultdict(list)
    for q in all_items:
        gcode = GRADE_CODE_MAP.get(q["grade"], "other")
        scode = SUBJ_CODE_MAP.get(q["subject"], "other")
        shard_id = f"{gcode}_{scode}"
        shards[shard_id].append(q)

    manifest_shards = []
    for shard_id in sorted(shards.keys()):
        qlist = shards[shard_id]
        out_path = BANKS_DIR / f"{shard_id}.json"
        out_path.write_text(json.dumps(qlist, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

        kp_counter = Counter()
        type_counter = Counter()
        diff_counter = Counter()
        for q in qlist:
            if q["knowledge_points"]:
                kp_counter[q["knowledge_points"][0]] += 1
            type_counter[q["std_type"]] += 1
            diff_counter[q["difficulty"]] += 1

        manifest_shards.append({
            "id": shard_id,
            "file": f"banks/{shard_id}.json",
            "subject": qlist[0]["subject"],
            "grade": qlist[0]["grade"],
            "count": len(qlist),
            "sizeBytes": out_path.stat().st_size,
            "types": dict(type_counter),
            "difficulties": dict(diff_counter),
            "topKnowledgePoints": [k for k, _ in kp_counter.most_common(12)],
        })

    manifest = {
        "version": "1.0.0",
        "totalQuestions": len(all_items),
        "v3Count": len(v3_items),
        "v4Count": len(v4_items),
        "shardCount": len(manifest_shards),
        "missingImagesCount": len(missing_images),
        "shards": manifest_shards,
    }
    (BANKS_DIR / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    # Export Rubric_Bank.csv (UTF-8-BOM for Excel / Google Sheet import)
    rubric_rows = []
    for q in all_items:
        if q["std_type"] != "llm_subjective":
            continue
        bundle = q.get("llm_grading_bundle") or {}
        rubric = bundle.get("rubric") or {}
        dims = rubric.get("dimensions") or []
        d1 = dims[0] if len(dims) > 0 else {}
        d2 = dims[1] if len(dims) > 1 else {}
        d3 = dims[2] if len(dims) > 2 else {}
        rubric_rows.append({
            "question_id": q["question_id"],
            "subject": q["subject"],
            "grade": q["grade"],
            "primary_kp": q["knowledge_points"][0] if q["knowledge_points"] else "",
            "triage_tier": q.get("triage_tier") or "text_native",
            "stem": q["stem"],
            "reference_answer": str(bundle.get("reference_answer") or ""),
            "ref_images": ";".join(q.get("ref_images") or []),
            "total_points": rubric.get("total_points", 100),
            "dim1_name": d1.get("name", ""),
            "dim1_weight": d1.get("weight", ""),
            "dim1_criteria": d1.get("criteria", ""),
            "dim2_name": d2.get("name", ""),
            "dim2_weight": d2.get("weight", ""),
            "dim2_criteria": d2.get("criteria", ""),
            "dim3_name": d3.get("name", ""),
            "dim3_weight": d3.get("weight", ""),
            "dim3_criteria": d3.get("criteria", ""),
            "grading_bundle_json": json.dumps(bundle, ensure_ascii=False),
        })

    rubric_csv = EXPORTS_DIR / "Rubric_Bank.csv"
    if rubric_rows:
        with rubric_csv.open("w", encoding="utf-8-sig", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=list(rubric_rows[0].keys()))
            writer.writeheader()
            writer.writerows(rubric_rows)

    # Export 3-Tier Image Triage Manifest
    triage_rows = []
    tier_counts = Counter()
    ref_img_tier_counts = Counter()
    for q in all_items:
        if q.get("triage_tier"):
            tier_counts[q["triage_tier"]] += 1
            if q.get("ref_images"):
                ref_img_tier_counts[q["triage_tier"]] += 1
            triage_rows.append({
                "question_id": q["question_id"],
                "bank_version": q["bank_version"],
                "subject": q["subject"],
                "grade": q["grade"],
                "source_file": q["source_file"],
                "triage_tier": q["triage_tier"],
                "ref_image_count": len(q.get("ref_images") or []),
                "ref_images": ";".join(q.get("ref_images") or []),
                "reason": q.get("triage_reason", ""),
                "geometry_mode": (q.get("geometry_spec") or {}).get("mode", ""),
            })

    triage_csv = EXPORTS_DIR / "image_triage_manifest.csv"
    if triage_rows:
        with triage_csv.open("w", encoding="utf-8-sig", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=list(triage_rows[0].keys()))
            writer.writeheader()
            writer.writerows(triage_rows)

    summary = {
        "totalQuestions": len(all_items),
        "v3Count": len(v3_items),
        "v4Count": len(v4_items),
        "rubricBankCount": len(rubric_rows),
        "shardsCount": len(manifest_shards),
        "missingImagesCount": len(missing_images),
        "missingImagesSample": missing_images[:10],
        "triageTotalWithRefImages": sum(ref_img_tier_counts.values()),
        "triageCountsAll": dict(tier_counts),
        "triageCountsWithRefImages": dict(ref_img_tier_counts),
    }
    (EXPORTS_DIR / "image_triage_summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
