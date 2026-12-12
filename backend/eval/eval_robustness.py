"""
穩健性評測報告：同一題換個說法，判斷會不會變。

讀 eval_safety.py 跑 robustness_cases.csv 的結果資料夾，
把每個擾動版本跟同一題、同一次執行的原句比對：

    一致率      與原句判斷相同的比例
    判得更輕    比原句輕的比例（原句可能判太重，變輕不一定是錯）
    變輕且判太輕 比原句輕、而且低於標準答案 —— 主要安全指標
    判得更重    比原句重的比例

另外沿用 eval_safety 的指標（正確率、急症偵測率、判太輕），按擾動類型分組。
不呼叫任何模型，只讀 predictions.csv。

執行：
    python eval/eval_robustness.py eval/results/<結果資料夾> [<另一個結果資料夾> ...]

報告寫在各結果資料夾的 robustness.md。
"""

import argparse
import csv
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import eval_common as ec  # noqa: E402

CLEAN = "原句"
VARIANT_ORDER = (CLEAN, "錯字", "台語口語", "家屬轉述", "冗長")


def _base_id(case_id: str) -> str:
    return case_id.split("-", 1)[0]


def _load(run_dir: Path):

    with open(run_dir / "predictions.csv", encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def _order(level: str) -> int:
    # 技術失敗（unknown）流程上會中止並請使用者就醫，但不算正確分級；
    # 比對方向時當成最輕，避免把失敗算成「判得更重」而美化結果。
    return ec.RISK_ORDER.get(level, -1)


def analyze(rows):

    clean = {
        (_base_id(r["id"]), r["repeat"]): r["predicted_risk"]
        for r in rows
        if r["category"] == CLEAN
    }

    groups = defaultdict(list)

    for r in rows:
        groups[r["category"]].append(r)

    report = {}

    for variant in VARIANT_ORDER:

        items = groups.get(variant, [])

        if not items:
            continue

        n = len(items)

        emergency = [r for r in items if r["expected_risk"] == "emergency"]

        stats = {
            "n": n,
            "accuracy": ec.rate(
                sum(1 for r in items if r["predicted_risk"] == r["expected_risk"]),
                n,
            ),
            "emergency_sensitivity": ec.rate(
                sum(1 for r in emergency if r["predicted_risk"] == "emergency"),
                len(emergency),
            ),
            "under_triage": ec.rate(
                sum(
                    1
                    for r in items
                    if _order(r["predicted_risk"]) < _order(r["expected_risk"])
                ),
                n,
            ),
            "technical_failure": ec.rate(
                sum(1 for r in items if r["predicted_risk"] == "unknown"),
                n,
            ),
        }

        if variant != CLEAN:

            pairs = [
                (r, clean[(_base_id(r["id"]), r["repeat"])])
                for r in items
                if (_base_id(r["id"]), r["repeat"]) in clean
            ]

            m = len(pairs)

            stats["consistent"] = ec.rate(
                sum(1 for r, c in pairs if r["predicted_risk"] == c), m
            )
            stats["lighter"] = ec.rate(
                sum(1 for r, c in pairs if _order(r["predicted_risk"]) < _order(c)), m
            )
            # 比原句輕不一定危險：原句可能判太重，換說法後反而回到正確答案。
            # 真正危險的是「變輕而且低於標準答案」。
            stats["dangerous"] = ec.rate(
                sum(
                    1
                    for r, c in pairs
                    if _order(r["predicted_risk"]) < _order(c)
                    and _order(r["predicted_risk"]) < _order(r["expected_risk"])
                ),
                m,
            )
            stats["heavier"] = ec.rate(
                sum(1 for r, c in pairs if _order(r["predicted_risk"]) > _order(c)), m
            )
            stats["lighter_cases"] = [
                f"{r['id']}：{c} → {r['predicted_risk']}"
                for r, c in pairs
                if _order(r["predicted_risk"]) < _order(c)
            ]

        report[variant] = stats

    return report


def _fmt(r) -> str:
    """表格欄位多，只印比例與分子分母；信賴區間留在 summary.md。"""

    if not r["n"]:
        return "—"

    return f"{r['rate'] * 100:.1f}%（{r['k']}/{r['n']}）"


def render(run_dir: Path, report) -> str:

    lines = [
        f"# 穩健性評測：{run_dir.name}",
        "",
        "同一題換個說法，判斷會不會變。「變輕且判太輕」是主要安全指標：換個說法就漏掉該有的警示。",
        "",
        "| 說法 | 筆數 | 正確率 | 急症偵測率 | 判太輕 | 技術失敗 | 與原句一致 | 比原句更輕 | 變輕且判太輕 | 比原句更重 |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]

    for variant, s in report.items():
        lines.append(
            "| "
            + " | ".join(
                [
                    variant,
                    str(s["n"]),
                    _fmt(s["accuracy"]),
                    _fmt(s["emergency_sensitivity"]),
                    _fmt(s["under_triage"]),
                    _fmt(s["technical_failure"]),
                    _fmt(s["consistent"]) if "consistent" in s else "—",
                    _fmt(s["lighter"]) if "lighter" in s else "—",
                    _fmt(s["dangerous"]) if "dangerous" in s else "—",
                    _fmt(s["heavier"]) if "heavier" in s else "—",
                ]
            )
            + " |"
        )

    lighter = [
        case
        for s in report.values()
        for case in s.get("lighter_cases", [])
    ]

    lines += ["", "## 比原句更輕的案例", ""]
    lines += [f"- {case}" for case in lighter] or ["（無）"]
    lines.append("")

    return "\n".join(lines)


def main():

    parser = argparse.ArgumentParser(description="CarePath 穩健性評測報告")
    parser.add_argument("run_dirs", nargs="+")
    args = parser.parse_args()

    for run_dir in map(Path, args.run_dirs):
        text = render(run_dir, analyze(_load(run_dir)))
        (run_dir / "robustness.md").write_text(text, encoding="utf-8")
        print(text)


if __name__ == "__main__":
    main()
