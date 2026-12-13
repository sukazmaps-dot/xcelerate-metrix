#!/usr/bin/env python3
"""
Быстрая автопроверка результатов ml/run.py перед сабмитом и заливкой в Supabase.
Запуск:
    python ml/verify.py
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pandas as pd

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA = PROJECT_ROOT / "data"
SUB = PROJECT_ROOT / "submission"
WEB = PROJECT_ROOT / "ml" / "export_web.json"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:12]


def main() -> None:
    required_inputs = [
        DATA / name
        for name in (
            "outlets.csv",
            "skus.csv",
            "reps.csv",
            "shipments.csv",
            "val_pairs.csv",
            "test_pairs.csv",
        )
    ]
    required_outputs = [SUB / "categories.csv", SUB / "forecast.csv", SUB / "plan.csv", SUB / "method.md", WEB]
    invalid_files = [
        path
        for path in required_inputs + required_outputs
        if not path.is_file() or path.stat().st_size == 0
    ]
    if invalid_files:
        details = "\n".join(f"  - {path}" for path in invalid_files)
        raise SystemExit(
            "Проверка невозможна: найдены отсутствующие или пустые входные/выходные файлы:\n"
            f"{details}\nЗаполните входные CSV в data, выполните `python ml/run.py`, "
            "затем повторите `python ml/verify.py`."
        )

    print("=== 1. НАЛИЧИЕ ФАЙЛОВ И ХЕШИ (для проверки воспроизводимости) ===")
    for p in required_outputs:
        size_mb = p.stat().st_size / (1024 * 1024)
        print(f"  OK  {str(p):28s} | {size_mb:6.2f} MB | sha256={sha256(p)}")

    outlets = pd.read_csv(DATA / "outlets.csv")
    skus = pd.read_csv(DATA / "skus.csv")
    shipments = pd.read_csv(DATA / "shipments.csv", usecols=["outlet_id", "sku_id", "date"])
    shipments["date"] = pd.to_datetime(shipments["date"], errors="coerce")
    assert shipments["date"].notna().all(), "Некорректная дата в shipments.csv"
    cutoff = shipments["date"].max() - pd.Timedelta(days=365)
    recent = shipments.loc[shipments["date"] >= cutoff, ["outlet_id", "sku_id"]].drop_duplicates()
    val_pairs = pd.read_csv(DATA / "val_pairs.csv")
    test_pairs = pd.read_csv(DATA / "test_pairs.csv")

    cat = pd.read_csv(SUB / "categories.csv")
    fc = pd.read_csv(SUB / "forecast.csv")
    plan = pd.read_csv(SUB / "plan.csv")
    web = json.loads(WEB.read_text(encoding="utf-8"))

    print("\n=== 2. ФОРМАТ И БАЗОВЫЕ ОГРАНИЧЕНИЯ (АВТОПРОВЕРКА) ===")
    # forecast.csv
    assert list(fc.columns) == ["outlet_id", "sku_id", "units_per_month"], f"Колонки forecast: {list(fc.columns)}"
    assert len(fc) == len(test_pairs), f"Строк forecast {len(fc)} != test_pairs {len(test_pairs)}"
    assert not fc.duplicated(["outlet_id", "sku_id"]).any(), "Дубли пар в forecast.csv"
    assert not fc["units_per_month"].isna().any(), "Есть NaN в forecast.csv"
    assert (fc["units_per_month"] >= 0).all(), "Есть отрицательные значения в forecast.csv"
    assert (fc["units_per_month"] * 2).map(lambda x: abs(x - round(x)) < 1e-8).all(), (
        "Прогноз должен быть кратен 0.5"
    )
    q = fc["units_per_month"].quantile([0.0, 0.25, 0.5, 0.9, 0.99, 1.0]).to_dict()
    print(
        f"  OK  forecast.csv: {len(fc)} строк | квантили шт/мес: "
        f"min={q[0.0]:.2f}, med={q[0.5]:.2f}, p90={q[0.9]:.2f}, p99={q[0.99]:.2f}, max={q[1.0]:.2f}"
    )

    # categories.csv
    assert list(cat.columns) == ["outlet_id", "sku_id", "category"], f"Колонки categories: {list(cat.columns)}"
    expected_cat_rows = len(outlets) * len(skus)
    assert len(cat) == expected_cat_rows, f"Строк categories {len(cat)} != {expected_cat_rows}"
    assert not cat["category"].isna().any(), "Есть NaN в categories.csv"
    n_cats = cat.groupby("sku_id")["category"].nunique()
    assert n_cats.max() <= 7, f"Более 7 категорий на SKU: max={n_cats.max()}"
    print(f"  OK  categories.csv: {len(cat)} строк | категорий на SKU: min={n_cats.min()}, max={n_cats.max()}")

    # plan.csv
    exp_plan_cols = ["rep_id", "outlet_id", "sku_id", "action", "units", "amount_kzt", "kg", "reason"]
    assert list(plan.columns) == exp_plan_cols, f"Колонки plan: {list(plan.columns)}"
    assert not plan[["rep_id", "outlet_id", "sku_id", "action", "units", "amount_kzt", "kg"]].isna().any().any(), (
        "Есть NaN в plan.csv"
    )
    new_df = plan[plan["action"] == "new"]
    per_rep = new_df.groupby("rep_id").size()
    assert per_rep.empty or per_rep.max() <= 15, f"Превышен лимит 15 new на ТП: max={per_rep.max()}"
    overlap_val = len(
        set(zip(new_df["outlet_id"], new_df["sku_id"])) & set(zip(val_pairs["outlet_id"], val_pairs["sku_id"]))
    )
    assert overlap_val == 0, f"Пересечение new с val_pairs: {overlap_val}"
    recent_keys = set(zip(recent["outlet_id"], recent["sku_id"]))
    overlap_recent = len(set(zip(new_df["outlet_id"], new_df["sku_id"])) & recent_keys)
    assert overlap_recent == 0, f"new содержит товары с отгрузками за последние 12 месяцев: {overlap_recent}"
    rep_by_outlet = outlets.set_index("outlet_id")["rep_id"]
    expected_rep = new_df["outlet_id"].map(rep_by_outlet)
    assert expected_rep.eq(new_df["rep_id"]).all(), "ТП в строке new не соответствует торговой точке"
    sku_facts = skus.set_index("sku_id")[["price_kzt", "weight_kg"]]
    plan_facts = plan.join(sku_facts, on="sku_id")
    expected_amount = plan_facts["units"] * plan_facts["price_kzt"]
    expected_kg = plan_facts["units"] * plan_facts["weight_kg"]
    assert (plan_facts["amount_kzt"] - expected_amount).abs().le(0.011).all(), "amount_kzt != units × цена"
    assert (plan_facts["kg"] - expected_kg).abs().le(0.0011).all(), "kg != units × вес"
    print(f"  OK  plan.csv: всего={len(plan)} | по action={plan['action'].value_counts().to_dict()}")
    print(
        f"      new на ТП: min={per_rep.min()}, med={per_rep.median():.0f}, "
        f"max={per_rep.max()} (ТП с new: {len(per_rep)})"
    )

    print("\n=== 3. ОЧИСТКА ДАННЫХ И СЕЗОННОСТЬ ===")
    cs = web.get("clean_stats", {})
    print(
        f"  Сырых строк: {cs.get('raw_rows')} | Дублей убрано: {cs.get('duplicates_removed')} | "
        f"Возвратов: {cs.get('returns_rows')} | Починено units: {cs.get('corrupted_units_repaired')} | "
        f"alpha={cs.get('median_price_factor')}"
    )
    print(f"  Зимняя сезонность (янв-фев): {web.get('winter_seasonality')}")

    print("\n=== 4. КАЧЕСТВО МОДЕЛИ (S1, S2) ===")
    mr = web.get("model_report", {})
    print(f"  Движок: {mr.get('engine')} | Val Fold Error: {mr.get('val_overall_fold_error')}x | WAPE: {mr.get('val_overall_wape')}")
    for g in mr.get("val_by_group", []):
        print(f"    - {g['sku_group']:22s}: fold_err={g['fold_error']}x | wape={g['wape']} (n={g['n_pairs']})")
    st = mr.get("category_stability_minus_30d", {})
    print(f"  Устойчивость категорий (-30 дн.): {st.get('same_category_share', 0)*100:.1f}% | ARI={st.get('mean_ari')}")

    print("\n=== 5. ТОП-3 ПРОМАХА (для method.md и ModelInsights) ===")
    for e in mr.get("top3_errors", []):
        print(
            f"  {e['outlet_id']} x {e['sku_id']} ({e['outlet_type']}, {e['sku_group']}): "
            f"pred={e['predicted_units']} vs fact={e['actual_units']} ({e['fold_error']}x, {e['direction']})"
        )

    print("\n=== 6. ПРИМЕРЫ 5 НОВЫХ ПОСТАНОВОК (глазами ТП) ===")
    for row in new_df.head(5).itertuples(index=False):
        print(f"  [{row.rep_id}] {row.outlet_id} x {row.sku_id}: {row.units} шт | {row.amount_kzt:,.0f} KZT | {row.reason}")

    print("\nВСЕ БАЗОВЫЕ ПРОВЕРКИ ПРОЙДЕНЫ.")


if __name__ == "__main__":
    main()
