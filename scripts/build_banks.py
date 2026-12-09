#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Offline Question Bank Builder & 3-Tier Image Triage
Parses raw_data/master_atomic_question_bank_v3.md (3,540 items) and
raw_data/master_atomic_question_bank_v4.md (505 items) into sharded JSON files
under banks/, exports exports/Rubric_Bank.csv and exports/image_triage_manifest.csv.
"""

import csv
import hashlib
import json
import os
import random
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
from hanzi_confusables import generate_word_distractors

BASE_DIR = Path(__file__).resolve().parent.parent
WORKSPACE_ROOT = BASE_DIR.parent
RAW_DIR = BASE_DIR / "raw_data"
BANKS_DIR = BASE_DIR / "banks"
EXPORTS_DIR = BASE_DIR / "exports"
IMAGES_DIR = BASE_DIR / "assets" / "images"

DOCX_NS = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
DOCX_W_VAL = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}val"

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


def clean_glued_stem(stem: str) -> str:
    """Strip leaked previous-question answers/explanations glued before the real question."""
    if not stem:
        return stem
    leaked_prefix_re = re.compile(
        r"(此病句为|故答案为|本题主要考查|本题主要是对|本题考查|找主干，看搭配是否恰当|篱笆；蝴蝶的一种|因此，上面图一|这道题考查)"
    )
    if not leaked_prefix_re.search(stem[:400]):
        return stem
    # Look for a clean new question boundary after the leaked prefix
    boundary_patterns = [
        re.compile(r"\n(判断下列说法是否正确[^\n]*)"),
        re.compile(r"\n(\d{2,3}\s*[．\.]\s*(?:按要求|填空题|读|看|选择|判断|填空|修改|根据|照样子|用|把|将|下列|下面|白居易))"),
    ]
    for pat in boundary_patterns:
        m = pat.search(stem)
        if m:
            candidate = stem[m.start(1):].strip()
            # Only accept if the remaining stem has real content and no leaked explanation marker
            if len(candidate) >= 15 and not re.search(r"(本题主要考查|本题主要是对|本题考查|故答案为|这道题考查)", candidate):
                return candidate
    return stem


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


def _norm_docx_key(s: str, strip_leading_num: bool = False) -> str:
    s = re.sub(r"[\s\u3000\xa0]+", "", s or "")
    s = s.replace("（", "(").replace("）", ")").replace("“", '"').replace("”", '"')
    if strip_leading_num:
        s = re.sub(r"^(?:\(\d+\)|\d+[\.．、])", "", s)
    return s


def extract_docx_formatted_paragraphs(docx_path: Path):
    """Extract paragraphs with underline/wavy/emphasis-dot runs from a .docx file."""
    results = []
    try:
        with zipfile.ZipFile(docx_path) as z:
            xml_bytes = z.read("word/document.xml")
        root = ET.fromstring(xml_bytes)
    except Exception:
        return results

    for p in root.findall(".//w:p", DOCX_NS):
        runs = []
        has_special = False
        for r in p.findall(".//w:r", DOCX_NS):
            t = "".join(x.text or "" for x in r.findall(".//w:t", DOCX_NS))
            if not t:
                continue
            rpr = r.find("w:rPr", DOCX_NS)
            u = rpr.find("w:u", DOCX_NS) if rpr is not None else None
            em = rpr.find("w:em", DOCX_NS) if rpr is not None else None
            u_val = u.attrib.get(DOCX_W_VAL) if u is not None else None
            em_val = em.attrib.get(DOCX_W_VAL) if em is not None else None

            fmt = None
            if em_val and em_val != "none":
                fmt = "dot"
                has_special = True
            elif u_val and u_val != "none":
                fmt = "wavy" if "wave" in u_val.lower() else "uline"
                has_special = True
            runs.append((t, fmt))

        if not has_special or not runs:
            continue

        merged = []
        for t, fmt in runs:
            if merged and merged[-1][1] == fmt:
                merged[-1] = (merged[-1][0] + t, fmt)
            else:
                merged.append((t, fmt))

        plain = "".join(t for t, _ in merged)
        marked_parts = []
        for idx, (t, fmt) in enumerate(merged):
            prev_t = merged[idx - 1][0] if idx > 0 else ""
            next_t = merged[idx + 1][0] if idx + 1 < len(merged) else ""
            is_only_space = t.strip() == ""
            if fmt is None:
                marked_parts.append(t)
            elif is_only_space:
                in_quotes = prev_t.rstrip().endswith(("“", '"', "「")) and next_t.lstrip().startswith(("”", '"', "」"))
                if in_quotes:
                    marked_parts.append("[[wavy]]～～～[[/wavy]]" if fmt == "wavy" else "[[uline]]＿＿＿[[/uline]]")
                elif len(t) >= 2:
                    marked_parts.append("________")
                else:
                    marked_parts.append(t)
            else:
                if fmt == "dot":
                    marked_parts.append(f"[[dot]]{t}[[/dot]]")
                elif fmt == "wavy":
                    marked_parts.append(f"[[wavy]]{t}[[/wavy]]")
                else:
                    if re.fullmatch(r"[_＿\s]+", t):
                        marked_parts.append(t)
                    else:
                        marked_parts.append(f"[[uline]]{t}[[/uline]]")

        marked = "".join(marked_parts)
        if marked != plain:
            results.append((plain, marked))
    return results


def build_docx_format_index():
    """Index formatted paragraphs from original .docx question banks if present in workspace."""
    index = {}
    for folder_name in ("4年級語文題庫", "4上數學題庫"):
        folder = WORKSPACE_ROOT / folder_name
        if not folder.exists():
            continue
        for docx_file in folder.rglob("*.docx"):
            paras = extract_docx_formatted_paragraphs(docx_file)
            exact_map = {}
            body_map = {}
            for plain, marked in paras:
                k_exact = _norm_docx_key(plain, strip_leading_num=False)
                if len(k_exact) >= 6:
                    exact_map[k_exact] = (plain, marked)
                k_body = _norm_docx_key(plain, strip_leading_num=True)
                if len(k_body) >= 12:
                    # Strip leading number from marked text too so we can re-attach stem's prefix
                    m_strip = re.sub(r"^\s*(?:[（(]\d+[）)]|\d+[\.．、])\s*", "", marked)
                    body_map[k_body] = (plain, m_strip)
            index[docx_file.name] = {"exact": exact_map, "body": body_map}
    return index


def recover_docx_formatting(stem: str, source_file: str, docx_index: dict):
    """Restore [[wavy]], [[uline]], [[dot]], and underlined blanks into stem lines."""
    if not stem or not source_file or source_file not in docx_index:
        return stem, False
    maps = docx_index[source_file]
    exact_map = maps["exact"]
    body_map = maps["body"]
    lines = stem.split("\n")
    new_lines = []
    changed = False
    for line in lines:
        k_exact = _norm_docx_key(line, strip_leading_num=False)
        if k_exact in exact_map:
            _, marked = exact_map[k_exact]
            if marked != line:
                new_lines.append(marked)
                changed = True
                continue
        k_body = _norm_docx_key(line, strip_leading_num=True)
        if k_body in body_map:
            _, marked_body = body_map[k_body]
            m_pref = re.match(r"^(\s*(?:[（(]\d+[）)]|\d+[\.．、])\s*)", line)
            prefix = m_pref.group(1) if m_pref else ""
            rebuilt = prefix + marked_body
            if rebuilt != line:
                new_lines.append(rebuilt)
                changed = True
                continue
        new_lines.append(line)
    return "\n".join(new_lines), changed


def format_markers_for_rubric(text: str) -> str:
    """Convert internal formatting markers into clear Chinese annotations for Cloud AI grading."""
    if not text:
        return ""
    s = re.sub(r"\[\[wavy\]\](.*?)\[\[/wavy\]\]", r"【波浪线：\1】", text, flags=re.S)
    s = re.sub(r"\[\[uline\]\](.*?)\[\[/uline\]\]", r"【画线：\1】", s, flags=re.S)
    s = re.sub(r"\[\[dot\]\](.*?)\[\[/dot\]\]", r"【加点：\1】", s, flags=re.S)
    return s


SUBQ_PREFIX_RE = re.compile(r"^\s*([（(][1-9一二三四五六七八九][）)]|\d{1,3}[\.．、]|[①②③④⑤⑥⑦⑧⑨])")
QUOTE_SYMBOL_RE = re.compile(r'[“"\'「]\s*(?:\[\[(?:wavy|uline)\]\].*?\[\[/(?:wavy|uline)\]\]|[_＿—─～~]+)\s*[”"\'」]')
REAL_BLANK_RE = re.compile(r"_{2,}|＿{2,}|（\s*）|\(\s*\)")
HIGHLIGHT_ASK_RE = re.compile(
    r"(?:请用|请你用|用)[“\"'「]\s*(?:\[\[(?:wavy|uline)\]\].*?\[\[/(?:wavy|uline)\]\]|[_＿—─～~波浪横直曲线]+)\s*[”\"'」]?\s*(?:在[^\n。！？]{0,8})?(?:画|勾|标|划)"
    r"|(?:请)?(?:画出|勾画出|划出|画出来)(?:文中|短文中|片段中|选文中|下面|有关|相关|描写|写|体现|表现|中心|比喻|拟人|排比|关键|主要|一处)?[^。！？\n]{0,28}(?:句子|语句|词句|词语|部分|表现|内容|地方|原因|心理|动作|神态|片段|话|一处)"
    r"|围绕哪句话来写的？请(?:用[^。！？\n]{0,10})?画出来"
)
INLINE_CHOICE_TRIGGER_RE = re.compile(r"划去|划掉|画去|用[“\"]?[√/\\／][”\"]?|打[“\"]?√[”\"]?|画[“\"]?√[”\"]?|正确(?:的)?(?:读音|词语|字)|不恰当的词语|不正确的读音")
INLINE_CHOICE_PAREN_RE = re.compile(r"[（(]([^）()\n]{1,12}[\s/、]+[^）()\n]{1,12})[）)]|〔([^〕\n]{1,20})〕")


def _norm_cn_match(s: str) -> str:
    return re.sub(r'[\s\u3000\[\]a-zA-Z0-9/，。！？；：、""\'\'（）()《》【】…—\-·①②③④⑤⑥⑦⑧⑨]', "", s or "")


def _is_subq_line(line: str) -> bool:
    t = (line or "").strip()
    m = SUBQ_PREFIX_RE.match(t)
    if not m:
        return False
    # Circled numbers ①②③ on long narrative paragraphs are paragraph indices, not sub-questions
    if m.group(1) in "①②③④⑤⑥⑦⑧⑨" and len(t) > 25 and not re.search(r"[？?]|_{2,}|画出|填空|写一写|说说|回答", t):
        return False
    return True


def _extract_expected_highlight_spans(stem: str, ref_ans: str, subq: str = ""):
    """Extract target passage sentences/clauses that appear in reference_answer for instant frontend grading."""
    clean_stem = re.sub(r"\[\[/?(?:wavy|uline|dot)\]\]", "", stem or "")
    clean_ref = re.sub(r"\[\[/?(?:wavy|uline|dot)\]\]", "", ref_ans or "")
    if not clean_ref.strip():
        return []

    # Try narrowing reference_answer to this subq's section if possible
    ref_segment = clean_ref
    if subq:
        sq_num = re.sub(r"[^0-9一二三四五六七八九]", "", subq)
        if sq_num:
            m_seg = re.search(
                rf"(?:^|\s)[（(]?{re.escape(sq_num)}[）)\.．、](.*?)(?=(?:\s+[（(]?\d+[）)\.．、])|$)",
                clean_ref,
                flags=re.S,
            )
            if m_seg and len(_norm_cn_match(m_seg.group(1))) >= 5:
                ref_segment = m_seg.group(1)

    def match_against(target_ref: str):
        ref_norm = _norm_cn_match(target_ref)
        if not ref_norm:
            return []
        passage_lines = []
        for line in clean_stem.split("\n"):
            t = line.strip()
            if len(t) > 16 and not _is_subq_line(t) and "![" not in t:
                passage_lines.append(t)
        found = []
        for pl in passage_lines:
            # Strip leading paragraph circle number if any
            pl_body = re.sub(r"^[①②③④⑤⑥⑦⑧⑨]\s*", "", pl)
            sents = [s.strip() for s in re.split(r"(?<=[。！？])", pl_body) if len(s.strip()) >= 4]
            for s in sents:
                sn = _norm_cn_match(s)
                if len(sn) >= 5 and sn in ref_norm:
                    found.append(s)
                else:
                    clauses = [c.strip() for c in re.split(r"(?<=[，；。！？])", s) if len(c.strip()) >= 4]
                    for c in clauses:
                        cn = _norm_cn_match(c)
                        if len(cn) >= 5 and cn in ref_norm:
                            found.append(c)
        return list(dict.fromkeys(found))

    spans = match_against(ref_segment)
    if not spans and ref_segment != clean_ref:
        spans = match_against(clean_ref)
    return spans


def build_subjective_spec(q: dict):
    """Analyze non-geometry llm_subjective stem to enable interactive underlining, inline choices & inline blanks."""
    if q.get("std_type") != "llm_subjective" or q.get("triage_tier") == "jsxgraph_geometry":
        return None

    stem = str(q.get("stem") or "")
    ref_ans = str(((q.get("llm_grading_bundle") or {}).get("reference_answer")) or "")
    lines = stem.split("\n")

    highlight_tasks = []
    cur_subq = ""
    hl_idx = 0
    for line in lines:
        if _is_subq_line(line):
            cur_subq = SUBQ_PREFIX_RE.match(line.strip()).group(1).strip()
        # Check for highlight/underline tasks (exclude drawing shapes/charts in math)
        if q.get("subject") == "语文" and HIGHLIGHT_ASK_RE.search(line):
            # Exclude "画出正确的词语 / 括号内不正确的读音" which are inline-choice tasks, not passage underline
            if re.search(r"括号[里内]?.*(?:词语|读音)|正确(?:的)?(?:读音|词语)", line) and not re.search(r"句子|语句|片段|表现|中心句|哪句话|一处", line):
                continue
            hl_idx += 1
            is_wavy = bool(re.search(r"波浪|曲线|～|~|\[\[wavy\]\]", line))
            style = "wavy" if is_wavy else "underline"
            task_id = f"{cur_subq}-划线" if cur_subq else f"划线{hl_idx}"
            existing_ids = {t["id"] for t in highlight_tasks}
            if task_id in existing_ids:
                task_id = f"{task_id}{hl_idx}"
            expected_spans = _extract_expected_highlight_spans(stem, ref_ans, cur_subq)
            match_mode = "any_one" if re.search(r"一处|一句|任选|其中一", line) else "all"
            highlight_tasks.append({
                "id": task_id,
                "subq": cur_subq,
                "style": style,
                "label": re.sub(r"\[\[/?(?:wavy|uline|dot)\]\]", "", line.strip())[:80],
                "expected_spans": expected_spans,
                "match_mode": match_mode,
                "auto_grade": len(expected_spans) > 0,
            })

    # Detect inline choices like （站在  躺在） or （dī tī）
    has_choice_trigger = bool(INLINE_CHOICE_TRIGGER_RE.search(stem))
    choice_matches = []
    if has_choice_trigger:
        for m in INLINE_CHOICE_PAREN_RE.finditer(stem):
            inner = (m.group(1) or m.group(2) or "").strip()
            parts = [p for p in re.split(r"[\s/、，,]+", inner) if p]
            if 2 <= len(parts) <= 4 and all(len(p) <= 8 for p in parts):
                choice_matches.append(parts)
    strike_mode = "strike" if re.search(r"划去|划掉|画去", stem) else "select"

    # Count real fill-in-the-blanks (after masking quoted line symbols)
    stem_no_qsym = QUOTE_SYMBOL_RE.sub("“【划线】”", stem)
    real_blanks = REAL_BLANK_RE.findall(stem_no_qsym)
    subq_matches = [SUBQ_PREFIX_RE.match(l.strip()).group(1).strip() for l in lines if _is_subq_line(l)]

    has_modify_symbol = "修改符号" in stem
    is_structured = bool(
        highlight_tasks
        or len(choice_matches) > 0
        or len(real_blanks) > 0
        or len(subq_matches) >= 2
    )

    # Pure highlight auto-gradable check: has highlight_tasks with expected_spans, 0 blanks, 0 extra open subqs
    hl_subqs = {t["subq"] for t in highlight_tasks if t["subq"]}
    other_subqs = [sq for sq in subq_matches if sq not in hl_subqs]
    pure_highlight_auto = bool(
        highlight_tasks
        and all(t["auto_grade"] for t in highlight_tasks)
        and len(real_blanks) == 0
        and len(choice_matches) == 0
        and len(other_subqs) == 0
    )

    return {
        "mode": "structured" if is_structured else "open_text",
        "has_highlight_task": len(highlight_tasks) > 0,
        "highlight_tasks": highlight_tasks,
        "pure_highlight_auto": pure_highlight_auto,
        "has_inline_choices": len(choice_matches) > 0,
        "inline_choice_count": len(choice_matches),
        "strike_mode": strike_mode,
        "blank_count": len(real_blanks),
        "subq_count": len(subq_matches),
        "has_modify_symbol": has_modify_symbol,
    }


def parse_bank_file(md_path: Path, source_tag: str, docx_index: dict = None):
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
        source_file = meta.get("source_file", "")
        if docx_index:
            stem, _ = recover_docx_formatting(stem, source_file, docx_index)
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

        stem = clean_glued_stem(stem)
        if isinstance(llm_bundle, dict) and llm_bundle.get("stem"):
            llm_bundle["stem"] = clean_glued_stem(str(llm_bundle["stem"]))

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

        subj_spec = build_subjective_spec(q)
        if subj_spec:
            q["subjective_spec"] = subj_spec

        items.append(q)
    return items


FRONTEND_BLANK_RE = re.compile(r"_{2,}|＿{2,}|（\s*）|\(\s*\)|【\s*】|\[\s*\]")


def _extract_xizuo_topic(q: dict):
    origin = str(q.get("source_origin") or "")
    exp = str(q.get("explanation") or "")
    kps = " ".join(q.get("knowledge_points") or [])
    m = re.search(r"习作[：:·]\s*([^\s练习卷课后作业测试卷，。；]+)", origin)
    if m:
        return m.group(1).strip("《》“”")
    m = re.search(r"习作[：:·]\s*([^\s·，。；]+)", kps)
    if m:
        return m.group(1).strip("《》“”")
    m = re.search(r"本次习作(?:内容为|主题为|是)[“《]([^”》]+)[”》]", exp)
    if m:
        return m.group(1).strip()
    if "心儿怦怦跳" in exp:
        return "心儿怦怦跳"
    return None


def _extract_lesson_title(q: dict):
    """Extract specific lesson/poem/story title from knowledge_points[0] or source_origin (never unit fallback)."""
    kps = q.get("knowledge_points") or []
    if kps:
        kp0 = str(kps[0]).strip()
        m = re.search(r"《([^》]+)》", kp0)
        if m:
            return m.group(1).strip()
        m = re.match(r"^(?:识字|课文|阅读|古诗|文言文|习作|口语交际|快乐读书吧)[：:]\s*([^·，。；(（]+)", kp0)
        if m:
            return m.group(1).strip()
    origin = str(q.get("source_origin") or "")
    m = re.search(r"《([^》]+)》", origin)
    if m:
        return m.group(1).strip()
    return None


def repair_question_context(q: dict):
    """Auto-repair recoverable missing context (composition topic or lesson title) in-place."""
    stem = (q.get("stem") or "").strip()
    if not stem:
        return None
    opts = q.get("options") or []
    opt_text = " ".join(str(o.get("text") or "") for o in opts)
    s_imgs = extract_image_paths(stem)
    has_prompt_img = bool(s_imgs or q.get("media_files"))

    # 1. Missing composition topic (本次习作 / 这次习作)
    if re.search(r"(本次习作|这次习作|此次习作|本次作文|这次作文)", stem) and "【本次习作：" not in stem:
        topic = _extract_xizuo_topic(q)
        if topic:
            q["stem"] = f"【本次习作：《{topic}》】\n{stem}"
            return f"prepended_xizuo_topic:{topic}"

    # 2. Unspecified lesson / poem / story title (without 《...》)
    if not has_prompt_img and "《" not in stem and "《" not in opt_text:
        needs_lesson = False
        if re.search(r"(课文|本课|这篇课文|这首诗|这首古诗|本诗|这首儿童诗|这篇节选)", stem):
            if (
                len(stem) < 160
                and ">" not in stem
                and not re.search(r"(节选|课内阅读|阅读课文片段|复述课文|本学期所学的课文中|仿照课文)", stem)
            ):
                needs_lesson = True
        elif re.search(r"^(这个故事|这幅画|他|她|它|他们)", stem):
            if "“" not in stem and "「" not in stem and len(stem) < 100:
                needs_lesson = True

        if needs_lesson:
            title = _extract_lesson_title(q)
            if title:
                q["stem"] = f"【课文《{title}》】{stem}"
                return f"prepended_lesson_title:{title}"

    return None


def audit_question_quality(q: dict):
    """Return list of blocking defect reasons; empty list means question passes quality gate."""
    reasons = []
    stem = (q.get("stem") or "").strip()
    req = (q.get("requirements") or "").strip()
    full_prompt = stem + ("\n" + req if req else "")
    stem_clean = re.sub(r"\s+", "", stem)
    opts = q.get("options") or []
    non_red_opts = [o for o in opts if not o.get("is_redundant")]
    opt_text = "\n".join(f"{o.get('key', '')}. {o.get('text', '')}" for o in opts)

    s_imgs = extract_image_paths(stem)
    has_prompt_img = bool(s_imgs or q.get("media_files"))

    # 1. Placeholder / empty stem with no prompt image
    if (re.search(r"(请结合下方图[片示表]|原卷第\s*\d+\s*题)", stem) or len(stem_clean) < 4) and not has_prompt_img:
        reasons.append("placeholder_no_img")

    # 2. Explanation / answer leaked into stem
    if re.search(r"(本题主要考查|本题主要是对|本题考查|故答案为|因此，.*的做法是|参考答案|【解析】|【详解】|找主干，看搭配是否恰当)", stem):
        reasons.append("explanation_leaked_as_stem")

    # 3. Still missing composition topic
    if re.search(r"(本次习作|这次习作|此次习作|本次作文|这次作文)", full_prompt) and "【本次习作：" not in full_prompt:
        reasons.append("missing_xizuo_topic")

    # 4. Missing reading passage (选文/短文/选段/语段/这段话/上文/下文/文中/段中/第X自然段/上面的语段/上面选项)
    m_pass = re.search(
        r"(选文|短文|本文|选段|语段|片段|这段话|上文|下文|文中|段中|第[一二三四五六七八九十\d]+自然段|上面的语段|上面选项)",
        full_prompt,
    )
    if m_pass and not has_prompt_img:
        lines = [ln.strip() for ln in stem.splitlines() if ln.strip()]
        has_passage_body = (
            ">" in stem
            or len(stem) >= 260
            or any(
                len(ln) >= 75
                and not re.search(r"(下列|下面|选出|判断|填空|选择|正确|错误|哪一项|哪句|要求|题目|（\d{4})", ln[:20])
                for ln in lines
            )
        )
        is_self_contained = bool(
            re.search(r"(请写一个|请写一写|再仿写|插入语段中的位置|填上表示|读句子，照样子|本学期所学的课文中)", stem)
        )
        if not has_passage_body and not is_self_contained:
            names_book = bool(re.search(r"《[^》]+》", full_prompt))
            if not (names_book and not re.search(r"(选文|选段|语段|这段话|画横线|画线|划线)", full_prompt)):
                reasons.append("missing_reading_passage")

    # 5. Still unspecified lesson / poem / story
    if not has_prompt_img and "《" not in full_prompt and "《" not in opt_text:
        if re.search(r"(课文|本课|这篇课文|这首诗|这首古诗|本诗|这首儿童诗|这篇节选)", full_prompt):
            if (
                len(stem) < 160
                and ">" not in stem
                and not re.search(r"(节选|课内阅读|阅读课文片段|复述课文|本学期所学的课文中|仿照课文|我和阿妈走月亮)", stem)
            ):
                reasons.append("unspecified_lesson_or_story")
        elif re.search(r"^(这个故事|这幅画|他|她|它|他们)", stem):
            if "“" not in stem and "「" not in stem and len(stem) < 100:
                reasons.append("unspecified_lesson_or_story")

    # 6. Missing underline / emphasis dot markup (completely unanswerable: no markup & no pinyin clue)
    if re.search(r"(加点|带点|画线|划线|加下划线|画横线|画波浪线)", full_prompt) and not has_prompt_img:
        combined = full_prompt + "\n" + opt_text
        has_explicit_mark = bool(
            re.search(
                r"(\*\*[^*]+\*\*|<u>.*?</u>|\[\[(?:dot|uline|wavy)\]\]|\[[^\]]{1,6}\]|【[^】]{1,6}】|[·•]|`[^`]{1,4}`)",
                combined,
            )
        )
        has_quoted_word = bool(re.search(r"[“‘\"][^”’\"]{1,6}[”’\"]", combined))
        has_pinyin = bool(re.search(r"[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜüa-z]{2,}", opt_text, re.I))
        if not has_explicit_mark and not has_quoted_word and not has_pinyin:
            reasons.append("missing_mark_unanswerable")

    # 7. Missing figure / table
    if re.search(r"(如图|下图|上图|左图|右图|图中|下表|上表|表中|观察图|根据图|观察图片)", full_prompt) and not has_prompt_img:
        has_tbl = ("|" in stem) or ("\t" in stem)
        if not has_tbl and not re.search(r"(数位顺序表|条形统计图中|复式条形统计图中)", stem):
            reasons.append("missing_figure_or_table")

    # 8. Corrupted matching_pool (blank-slot mismatch, zero blanks, or garbage options)
    if q.get("std_type") == "matching_pool":
        if q.get("question_id") in {
            "P02-G4U-CN-0073", "P02-G4U-CN-0080", "P02-G4U-CN-0084", "P02-G4U-CN-0225",
            "P07-G6X-CN-0116", "P07-G6X-CN-0125", "P07-G6X-CN-0171", "P07-G6X-CN-0192",
        }:
            reasons.append("mp_unanswerable_number_only_options")
        mk = str((q.get("answer") or {}).get("machine_key") or "").strip()
        ans_pairs = re.findall(r"(\d+)\s*[-:]\s*([A-Z])", mk)
        slot_count = len(ans_pairs)
        blank_count = len(FRONTEND_BLANK_RE.findall(stem))

        if not has_prompt_img:
            if blank_count == 0:
                reasons.append("mp_no_blanks_in_stem")
            elif slot_count > 0 and blank_count != slot_count:
                reasons.append(f"mp_blank_slot_mismatch:{blank_count}!={slot_count}")

        is_pinyin_or_math = (
            q.get("subject") == "数学"
            or any(k in (stem + " ".join(q.get("knowledge_points") or [])) for k in ["拼音", "音节", "读音", "注音", "声母", "韵母"])
        )
        for o in opts:
            t = str(o.get("text") or "").strip()
            if re.match(r"^\d+[．.、]$", t):
                reasons.append("mp_garbage_option_numstub")
                break
            if not o.get("is_redundant") and re.match(r"^[A-F]$", t) and not re.search(r"A[．.\s、：:]", stem):
                reasons.append("mp_garbage_option_bare_letter")
                break
            if (
                not is_pinyin_or_math
                and re.match(r"^[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜüa-z]{1,4}$", t)
                and t not in ("a", "b", "c", "x", "y", "m", "cm", "km", "dm", "mm", "kg", "g", "t", "L", "mL")
            ):
                reasons.append("mp_garbage_option_stray_pinyin")
                break

    return reasons


UNORDERED_MATCHING_GROUPS = {
    "P06-G4U-CN-0328": {"unordered_groups": [["1", "2"], ["3", "4"], ["5", "6", "7", "8"], ["9", "10", "11", "12"], ["13", "14", "15", "16"]]},
    "P04-G4U-CN-0060": {"unordered_groups": [["2", "3", "4"]]},
    "P08-G4U-CN-0050": {"unordered_groups": [["1", "2"]]},
    "P04-G4U-CN-0074": {"unordered_groups": [["5", "6"]]},
    "P03-G4U-CN-0210": {"unordered_groups": [["1", "2"], ["3", "4"], ["5", "6"]]},
    "P04-G4U-CN-0072": {"unordered_groups": [["1", "2", "3"], ["4", "5", "6", "7"]]},
    "P03-G4U-CN-0211": {"unordered_groups": [["1", "2", "3"]]},
    "P02-G4U-CN-0268": {"unordered_groups": [["5", "6", "7"]]},
    "P02-G4U-CN-0281": {"unordered_groups": [["6", "7"]]},
    "P04-G4U-CN-0067": {"unordered_groups": [["3", "4"], ["5", "6"]]},
    "P06-G4U-CN-0271": {"unordered_groups": [["1", "2"]]},
    "P04-G4U-CN-0070": {"unordered_groups": [["4", "5", "6"]]},
    "P06-G4U-CN-0276": {"unordered_pair_groups": [[["1", "2"], ["3", "4"], ["5", "6"]], [["7", "8"], ["9", "10"], ["11", "12"]]]},
    "P09-G4U-MA-0192": {"unordered_groups": [["1", "2"]]},
    "P09-G4U-MA-0143": {"unordered_groups": [["1", "2"]]},
    "P07-G6X-CN-0082": {"unordered_groups": [["1", "2"], ["3", "4"]]},
    "P07-G6X-CN-0045": {"unordered_groups": [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], ["10", "11", "12"]]},
    "P07-G6X-CN-0063": {"unordered_groups": [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], ["10", "11", "12"], ["13", "14", "15", "16"]]},
    "P07-G6X-CN-0127": {"unordered_groups": [["11", "12"]]},
    "P07-G6X-CN-0005": {"unordered_groups": [["1", "2"], ["3", "4"], ["5", "6"]]},
    "P07-G6X-CN-0047": {"unordered_groups": [["1", "2", "3"], ["4", "5"], ["6", "7"]]},
}


def is_pinyin_to_hanzi_matching_pool(q: dict) -> bool:
    """Return True if q is a matching_pool question whose task is 看拼音写汉字/词语."""
    if q.get("std_type") != "matching_pool":
        return False
    stem = q.get("stem") or ""
    kps = " ".join(q.get("knowledge_points") or [])
    opts = q.get("options") or []
    non_red = [o.get("text", "") for o in opts if not o.get("is_redundant")]
    if not non_red or not any(re.search(r"[\u4e00-\u9fff]", t) for t in non_red):
        return False
    if any(kw in (stem + " " + kps) for kw in [
        "看拼音", "读拼音", "拼写", "规范书写词语", "生字特派员", "小小书法家",
        "会填汉字", "写得又对又好", "拼一拼", "拼读写", "词语盘点", "开心词典",
    ]):
        return True
    return False


def upgrade_pinyin_matching_pool(q: dict):
    """
    Clean zero-width spaces, strip pinyin-fragment garbage distractors,
    and attach per-slot 4-choice orthographic/homophone confusables (`slot_options`).
    """
    opts = q.get("options") or []
    for o in opts:
        if o.get("text"):
            o["text"] = re.sub(r"[\u200b\ufeff]", "", o["text"]).strip()

    if not is_pinyin_to_hanzi_matching_pool(q):
        return

    mk = str((q.get("answer") or {}).get("machine_key") or "").strip()
    pairs = re.findall(r"(\d+)\s*[-:]\s*([A-Z])", mk)
    if not pairs:
        return

    opt_by_key = {o["key"]: o["text"] for o in opts if not o.get("is_redundant")}
    all_answer_words = set(opt_by_key.values())
    qid = q.get("question_id", "")

    slot_options = {}
    pool_distractors = []
    seen_pool = set(all_answer_words)

    for slot_id, ans_key in pairs:
        raw_word = opt_by_key.get(ans_key, "")
        clean_word = re.sub(r"^\d+[．.]", "", raw_word).strip()
        if not clean_word or not re.search(r"[\u4e00-\u9fff]", clean_word):
            continue

        # If glued multi-word (e.g. "进攻　权势..."), use first word for distractor generation
        target_for_gen = re.split(r"[\u3000\s]+", clean_word)[0]
        distractors = generate_word_distractors(
            target_for_gen, n=3, forbid=all_answer_words, seed_key=f"{qid}:{slot_id}"
        )
        if len(distractors) < 3:
            continue

        for d in distractors:
            if d not in seen_pool:
                seen_pool.add(d)
                pool_distractors.append(d)

        choices = [{"text": clean_word, "is_correct": True}] + [
            {"text": d, "is_correct": False} for d in distractors
        ]
        h = hashlib.md5(f"{qid}:slot:{slot_id}".encode("utf-8")).hexdigest()
        rng = random.Random(int(h[:8], 16))
        rng.shuffle(choices)

        slot_options[slot_id] = [
            {"key": chr(65 + idx), "text": c["text"], "is_correct": c["is_correct"]}
            for idx, c in enumerate(choices)
        ]

    if slot_options:
        q["slot_options"] = slot_options

    # Replace any non-CJK / pinyin-fragment redundant options in q["options"] with real Hanzi distractors
    new_opts = [o for o in opts if not o.get("is_redundant")]
    used_keys = {o["key"] for o in new_opts}
    next_ord = 65
    for d in pool_distractors[:3]:
        while chr(next_ord) in used_keys:
            next_ord += 1
        k = chr(next_ord)
        used_keys.add(k)
        new_opts.append({"key": k, "text": d, "is_redundant": True})
    q["options"] = new_opts


def apply_unordered_groups(q):
    cfg = UNORDERED_MATCHING_GROUPS.get(q.get("question_id"))
    if not cfg:
        return
    ans = q.setdefault("answer", {})
    if "unordered_groups" in cfg:
        ans["unordered_groups"] = cfg["unordered_groups"]
    if "unordered_pair_groups" in cfg:
        ans["unordered_pair_groups"] = cfg["unordered_pair_groups"]


def main():
    BANKS_DIR.mkdir(parents=True, exist_ok=True)
    EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

    docx_index = build_docx_format_index()
    v3_items = parse_bank_file(RAW_DIR / "master_atomic_question_bank_v3.md", "v3", docx_index=docx_index)
    v4_items = parse_bank_file(RAW_DIR / "master_atomic_question_bank_v4.md", "v4", docx_index=docx_index)
    raw_all_items = v3_items + v4_items

    # Stage 1: Auto-repair recoverable context; Stage 2: Quarantine unfixable/broken questions
    all_items = []
    excluded_broken = []
    repaired_log = []
    reason_counter = Counter()

    for q in raw_all_items:
        repair_note = repair_question_context(q)
        if repair_note:
            repaired_log.append({
                "question_id": q["question_id"],
                "grade": q["grade"],
                "subject": q["subject"],
                "repair": repair_note,
            })

        defect_reasons = audit_question_quality(q)
        if defect_reasons:
            for r in defect_reasons:
                reason_counter[r.split(":")[0]] += 1
            excluded_broken.append({
                "question_id": q["question_id"],
                "std_type": q["std_type"],
                "grade": q["grade"],
                "subject": q["subject"],
                "reasons": defect_reasons,
                "stem": (q.get("stem") or "")[:240],
            })
            continue
        apply_unordered_groups(q)
        upgrade_pinyin_matching_pool(q)
        all_items.append(q)

    (EXPORTS_DIR / "excluded_broken_stems.json").write_text(
        json.dumps(
            {
                "count": len(excluded_broken),
                "repairedCount": len(repaired_log),
                "reasonCounts": dict(reason_counter.most_common()),
                "items": excluded_broken,
            },
            ensure_ascii=False,
            indent=2,
        ),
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
            "stem": format_markers_for_rubric(q["stem"]),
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
