"""Render the bounded sync-suite results as dependency-free SVG charts.

Run from the repository root:
    python3 docs/engineering/collaboration-results/render_charts.py
"""

import json
from pathlib import Path
from xml.sax.saxutils import escape


HERE = Path(__file__).resolve().parent


def load(name):
    data = json.loads((HERE / name).read_text())
    cases = data["cases"]
    if len(cases) != data["totalCases"] or len(cases) != 10:
        raise ValueError(f"unexpected case count in {name}")
    return cases


def label(case):
    scenario = case["scenario"]
    return f"{scenario} ({case['clients']} clients)" if scenario == "concurrent" else scenario


def svg(name, title, subtitle, rows, width=900):
    height = 118 + 36 * len(rows)
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" role="img" aria-label="{escape(title)}">',
        '<rect width="100%" height="100%" fill="#ffffff"/>',
        f'<text x="24" y="34" font-family="sans-serif" font-size="21" font-weight="700" fill="#172033">{escape(title)}</text>',
        f'<text x="24" y="57" font-family="sans-serif" font-size="12" fill="#526072">{escape(subtitle)}</text>',
    ]
    for index, (caption, value, maximum, color, display) in enumerate(rows):
        y = 88 + index * 36
        bar_width = round(520 * min(max(value / maximum, 0), 1), 2) if maximum else 0
        parts.extend([
            f'<text x="24" y="{y + 15}" font-family="sans-serif" font-size="12" fill="#172033">{escape(caption)}</text>',
            f'<rect x="295" y="{y}" width="520" height="20" rx="4" fill="#e8edf3"/>',
            f'<rect x="295" y="{y}" width="{bar_width}" height="20" rx="4" fill="{color}"/>',
            f'<text x="825" y="{y + 15}" font-family="sans-serif" font-size="12" fill="#172033">{escape(display)}</text>',
        ])
    parts.append('</svg>')
    (HERE / name).write_text("\n".join(parts) + "\n")


before = load("before-2026-11-07.json")
after = load("after-2026-11-07.json")
if [label(c) for c in before] != [label(c) for c in after]:
    raise ValueError("before and after scenarios differ")

before_passed = sum(bool(case["passed"]) for case in before)
after_passed = sum(bool(case["passed"]) for case in after)
pass_rows = [
    ("Before fixes", before_passed * 10, 100, "#597b9b", f"{before_passed}/10"),
    ("After fixes", after_passed * 10, 100, "#237a57", f"{after_passed}/10"),
]
svg("scenario-pass.svg", "Checks passed", "Percentage of the same 10 local checks that passed before and after the fixes.", pass_rows)

latencies = [float(case.get("convergenceMs") or 0) for case in after]
max_latency = max(latencies) if latencies else 1
def friendly_label(case):
    scenario = case["scenario"]
    if scenario == "concurrent":
        return f"{case['clients']} editors, {case['expectedTokens']} edits"
    return {"collision": "Same spot", "replay": "Repeated, reordered edits", "reconnect": "Disconnect and reconnect"}[scenario]


latency_rows = [
    (friendly_label(case), value, max_latency, "#3976b8", f"{value:.1f} ms")
    for case, value in zip(after, latencies)
    if case["scenario"] in {"concurrent", "collision", "replay", "reconnect"}
]
svg("convergence-time.svg", "Time to synchronize after edits", "Milliseconds from last edit sent until all copies and the server matched; one local run.", latency_rows)
