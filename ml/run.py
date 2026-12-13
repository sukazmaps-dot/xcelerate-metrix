#!/usr/bin/env python3
"""
XCELERATE x metrix — Автономное ML-ядро (ml/run.py)
Запуск одной командой:
    python ml/run.py

Работает полностью офлайн: читает только локальную папку DATA, без БД и интернета.
Генерирует:
  - submission/categories.csv
  - submission/forecast.csv
  - submission/plan.csv
  - ml/export_web.json (компактная витрина для Supabase / React / Telegram-бота)
"""

from __future__ import annotations

import json
import time
import warnings
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from scipy.stats import norm
from sklearn.decomposition import TruncatedSVD
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import Ridge
from sklearn.metrics import adjusted_rand_score
from sklearn.model_selection import GroupKFold, KFold
from sklearn.preprocessing import StandardScaler
from sklearn.tree import DecisionTreeRegressor
from method_report import build_method, metric as diagnostic_metric

try:
    import lightgbm as lgb
    HAS_LGB = True
except ImportError:
    HAS_LGB = False

warnings.filterwarnings("ignore")

# =============================================================================
# 0. ЕДИНАЯ КОНФИГУРАЦИЯ (путь DATA в одном месте для перезапуска жюри)
# =============================================================================
PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA = PROJECT_ROOT / "data"
OUT_SUBMISSION = PROJECT_ROOT / "submission"
OUT_WEB = PROJECT_ROOT / "ml" / "export_web.json"
REQUIRED_DATA_FILES = (
    "outlets.csv",
    "skus.csv",
    "reps.csv",
    "shipments.csv",
    "val_pairs.csv",
    "test_pairs.csv",
)
SEED = 42

# Гиперпараметры и бизнес-пороги (подстраиваются на валидации)
SVD_COMPONENTS = 10
NEW_LIMIT_PER_REP = 15
MAX_NEW_PER_OUTLET = 3      # мягкий лимит новых SKU на 1 точку
MAX_NEW_PER_SKU_REP = 5     # мягкий лимит одного SKU на 1 ТП
LAMBDA_PENALTY = 1.5        # вес штрафа за риск не окупить min_pack за 2 мес
MIN_PROB_PASS = 0.35        # минимальный порог шанса окупить min_pack
STALLED_FIRST_DAYS = 60     # зависло после 1-й отгрузки > 60 дней
CADENCE_MULT = 2.5          # выпало из личного ритма > 2.5x медианного интервала
CADENCE_MIN_DAYS = 45       # минимальная пауза для срабатывания правила ритма
COLD_START_K = 6.0          # сглаживание профиля новых точек: n / (n + K)

np.random.seed(SEED)


# =============================================================================
# ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
# =============================================================================
def resolve_col(df: pd.DataFrame, candidates: list[str], required: bool = True) -> str | None:
    """Автопоиск колонки по списку возможных алиасов."""
    lower_map = {c.lower(): c for c in df.columns}
    for cand in candidates:
        if cand in df.columns:
            return cand
        if cand.lower() in lower_map:
            return lower_map[cand.lower()]
    if required:
        raise KeyError(f"Не найдена ни одна из колонок {candidates}. Доступны: {list(df.columns)}")
    return None


def standardize_columns(raw: dict[str, pd.DataFrame]) -> dict[str, pd.DataFrame]:
    """Приводит заголовки CSV к единому внутреннему контракту."""
    outlets = raw["outlets"].copy()
    skus = raw["skus"].copy()
    reps = raw["reps"].copy()
    ship = raw["shipments"].copy()
    val = raw["val_pairs"].copy()
    test = raw["test_pairs"].copy()

    # outlets
    outlets = outlets.rename(columns={
        resolve_col(outlets, ["outlet_id", "id"]): "outlet_id",
        resolve_col(outlets, ["type", "outlet_type", "channel"]): "type",
        resolve_col(outlets, ["rep_id", "sales_rep_id"]): "rep_id",
    })
    for target, aliases in [
        ("area_m2", ["area_m2", "area", "sqm"]),
        ("checkouts", ["checkouts", "kassa", "pos_count"]),
        ("district", ["district", "region", "raion"]),
        ("locality", ["locality", "settlement", "city_type"]),
        ("is_key_account", ["is_key_account", "is_ka", "ka", "key_account"]),
        ("opened_at", ["opened_at", "open_date", "created_at"]),
    ]:
        col = resolve_col(outlets, aliases, required=False)
        if col and col != target:
            outlets = outlets.rename(columns={col: target})
        elif not col:
            outlets[target] = (
                False if target == "is_key_account"
                else (np.nan if target in ("area_m2", "checkouts", "opened_at") else "unknown")
            )
    outlets["is_key_account"] = (
        outlets["is_key_account"].astype(str).str.lower().isin(["1", "true", "yes", "ka", "да"])
    )

    # skus
    skus = skus.rename(columns={
        resolve_col(skus, ["sku_id", "id"]): "sku_id",
        resolve_col(skus, ["sku_group", "group", "category", "group_name"]): "sku_group",
        resolve_col(skus, ["price_kzt", "price"]): "price_kzt",
        resolve_col(skus, ["weight_kg", "weight", "unit_weight_kg"]): "weight_kg",
        resolve_col(skus, ["min_pack", "pack_size", "moq"]): "min_pack",
    })
    name_col = resolve_col(skus, ["name", "sku_name", "title"], required=False)
    if name_col and name_col != "name":
        skus = skus.rename(columns={name_col: "name"})
    elif not name_col:
        skus["name"] = skus["sku_id"]

    # reps
    reps = reps.rename(columns={resolve_col(reps, ["rep_id", "id"]): "rep_id"})
    sv_col = resolve_col(reps, ["supervisor_id", "sv_id", "supervisor"], required=False)
    if sv_col and sv_col != "supervisor_id":
        reps = reps.rename(columns={sv_col: "supervisor_id"})
    elif not sv_col:
        reps["supervisor_id"] = "SV1"
    rname_col = resolve_col(reps, ["rep_name", "name"], required=False)
    if rname_col and rname_col != "rep_name":
        reps = reps.rename(columns={rname_col: "rep_name"})
    elif not rname_col:
        reps["rep_name"] = reps["rep_id"]

    # shipments
    ship = ship.rename(columns={
        resolve_col(ship, ["outlet_id"]): "outlet_id",
        resolve_col(ship, ["sku_id"]): "sku_id",
        resolve_col(ship, ["date", "ship_date", "doc_date", "order_date"]): "date",
        resolve_col(ship, ["units", "qty", "quantity"]): "units",
        resolve_col(ship, ["amount_kzt", "amount", "revenue_kzt", "sum_kzt"]): "amount_kzt",
    })
    ship["date"] = pd.to_datetime(ship["date"], errors="coerce")

    # val_pairs & test_pairs
    for df in (val, test):
        df.rename(columns={
            resolve_col(df, ["outlet_id"]): "outlet_id",
            resolve_col(df, ["sku_id"]): "sku_id",
        }, inplace=True)
    y_col = resolve_col(
        val, ["units_per_month", "actual_units_per_month", "y_true", "target", "actual"], required=False
    )
    if y_col and y_col != "units_per_month":
        val = val.rename(columns={y_col: "units_per_month"})

    return {
        "outlets": outlets,
        "skus": skus,
        "reps": reps,
        "shipments": ship,
        "val_pairs": val,
        "test_pairs": test,
    }


def fold_error(y_true: np.ndarray, y_pred: np.ndarray) -> float:
    """Ошибка в разах: exp(MAE(ln(1+y), ln(1+y_hat)))."""
    return float(
        np.exp(np.mean(np.abs(np.log1p(np.maximum(y_true, 0.0)) - np.log1p(np.maximum(y_pred, 0.0)))))
    )


def wape(y_true: np.ndarray, y_pred: np.ndarray) -> float:
    denom = float(np.sum(np.abs(y_true)))
    return float(np.sum(np.abs(y_true - y_pred)) / denom) if denom > 0 else 0.0


# =============================================================================
# ЭТАП 1. ГЛУБОКАЯ ОЧИСТКА ОТГРУЗОК
# =============================================================================
def clean_shipments(
    shipments: pd.DataFrame,
    skus: pd.DataFrame,
    outlets: pd.DataFrame,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, dict[str, Any]]:
    """
    1) Удаляет полные дубли строк.
    2) Отделяет возвраты (units < 0 или amount_kzt < 0) в отдельную таблицу.
    3) Восстанавливает сбойные units через amount_kzt / (alpha * price_kzt) к кратности min_pack.
    4) Считает честный дневной/месячный темп и личный ритм заказов по каждой паре.
    """
    n_raw = len(shipments)
    df = shipments.drop_duplicates().copy()
    n_dups = n_raw - len(df)

    df = df.merge(
        skus[["sku_id", "sku_group", "price_kzt", "weight_kg", "min_pack"]], on="sku_id", how="left"
    )

    # Разделение продаж и возвратов
    is_return = (df["units"] < 0) | (df["amount_kzt"] < 0)
    ret_flag_col = resolve_col(df, ["is_return", "return_flag"], required=False)
    if ret_flag_col:
        is_return = is_return | df[ret_flag_col].astype(str).str.lower().isin(["1", "true", "yes", "да"])
    returns = df[is_return].copy()
    sales = df[~is_return].copy()

    # Медианный коэффициент цены (учёт скидки) на заведомо корректных строках
    expected_gross = sales["units"] * sales["price_kzt"]
    valid_mask = (sales["units"] > 0) & (sales["amount_kzt"] > 0) & (expected_gross > 0)
    ratios = pd.Series(np.nan, index=sales.index)
    ratios.loc[valid_mask] = sales.loc[valid_mask, "amount_kzt"] / expected_gross.loc[valid_mask]

    sane_ratios = ratios[(ratios >= 0.5) & (ratios <= 1.3)]
    alpha = float(sane_ratios.median()) if len(sane_ratios) > 0 else 0.965

    # Восстановление сбойных units
    corrupt_mask = (
        (sales["amount_kzt"] > 0)
        & ((sales["units"] <= 0) | (ratios < 0.5) | (ratios > 1.5) | ratios.isna())
    )
    n_repaired = int(corrupt_mask.sum())
    if n_repaired > 0:
        est_units = sales.loc[corrupt_mask, "amount_kzt"] / (
            alpha * sales.loc[corrupt_mask, "price_kzt"].clip(lower=1.0)
        )
        min_pack = sales.loc[corrupt_mask, "min_pack"].fillna(1).clip(lower=1)
        sales.loc[corrupt_mask, "units"] = np.maximum(1.0, np.round(est_units / min_pack) * min_pack)

    # Агрегация возвратов по паре
    ret_by_pair = (
        returns.groupby(["outlet_id", "sku_id"], as_index=False)
        .agg(return_units=("units", lambda s: float(np.abs(s).sum())), return_docs=("units", "size"))
    )

    max_date = sales["date"].max()
    min_date = sales["date"].min()

    # Ритм заказов и честный темп по каждой паре
    sales_sorted = sales.sort_values(["outlet_id", "sku_id", "date"])
    sales_sorted["prev_date"] = sales_sorted.groupby(["outlet_id", "sku_id"])["date"].shift(1)
    sales_sorted["gap_days"] = (sales_sorted["date"] - sales_sorted["prev_date"]).dt.days

    pair_stats = (
        sales_sorted.groupby(["outlet_id", "sku_id"], as_index=False)
        .agg(
            gross_units=("units", "sum"),
            gross_amount=("amount_kzt", "sum"),
            n_orders=("date", "nunique"),
            first_date=("date", "min"),
            last_date=("date", "max"),
            median_gap_days=("gap_days", "median"),
        )
    )
    pair_stats = pair_stats.merge(ret_by_pair, on=["outlet_id", "sku_id"], how="left")
    pair_stats["return_units"] = pair_stats["return_units"].fillna(0.0)
    pair_stats["return_docs"] = pair_stats["return_docs"].fillna(0).astype(int)
    pair_stats["net_units"] = np.maximum(0.0, pair_stats["gross_units"] - pair_stats["return_units"])

    pair_stats["active_days"] = (max_date - pair_stats["first_date"]).dt.days.clip(lower=30)
    pair_stats["days_since_last"] = (max_date - pair_stats["last_date"]).dt.days.clip(lower=0)
    pair_stats["units_per_month"] = pair_stats["net_units"] / pair_stats["active_days"] * 30.4375

    # Возвраты по ТП (для подсветки рисков на дашборде)
    ret_with_rep = returns.merge(outlets[["outlet_id", "rep_id"]], on="outlet_id", how="left")
    returns_by_rep = ret_with_rep.groupby("rep_id").size().to_dict()

    clean_stats = {
        "raw_rows": int(n_raw),
        "duplicates_removed": int(n_dups),
        "returns_rows": int(len(returns)),
        "corrupted_units_repaired": int(n_repaired),
        "median_price_factor": round(alpha, 4),
        "date_min": str(min_date.date()) if pd.notna(min_date) else None,
        "date_max": str(max_date.date()) if pd.notna(max_date) else None,
        "returns_by_rep": {str(k): int(v) for k, v in returns_by_rep.items()},
    }
    return sales, returns, pair_stats, clean_stats


# =============================================================================
# ЭТАП 2. ДНК КОРЗИНЫ, СЕЗОННОСТЬ, ДВОЙНИКИ И SVD (БЕЗ УТЕЧКИ ТАРГЕТА)
# =============================================================================
def compute_winter_seasonality(sales: pd.DataFrame) -> dict[str, float]:
    """Отношение среднемесячных продаж январь-февраль к среднегодовым по группе."""
    tmp = sales.copy()
    tmp["ym"] = tmp["date"].dt.to_period("M")
    tmp["month"] = tmp["date"].dt.month
    monthly = tmp.groupby(["sku_group", "ym", "month"], as_index=False)["units"].sum()

    seasonality: dict[str, float] = {}
    for grp, gdf in monthly.groupby("sku_group"):
        overall = float(gdf["units"].mean())
        winter = gdf[gdf["month"].isin([1, 2])]["units"]
        if len(winter) > 0 and overall > 0:
            seasonality[str(grp)] = float(np.clip(winter.mean() / overall, 0.45, 1.35))
        else:
            seasonality[str(grp)] = 1.0
    return seasonality


def build_outlet_dna(
    sales: pd.DataFrame,
    pair_stats: pd.DataFrame,
    outlets: pd.DataFrame,
    skus: pd.DataFrame,
    seasonality: dict[str, float],
) -> dict[str, Any]:
    """
    Строит:
      - доли 5 товарных групп (Basket DNA) + адаптивное сглаживание для новых точек;
      - KNN-прогноз по двойникам (косинусное сходство профилей корзины);
      - SVD-факторы с аналитической защитой от утечки целевой ячейки (leave-one-SKU-out).
    """
    groups = sorted(skus["sku_group"].unique().tolist())
    sku_ids = sorted(skus["sku_id"].unique().tolist())
    outlet_ids = sorted(outlets["outlet_id"].unique().tolist())

    max_date = sales["date"].max()
    outlet_orders = (
        sales.groupby("outlet_id", as_index=False)
        .agg(
            n_orders_total=("date", "nunique"),
            n_active_skus=("sku_id", "nunique"),
            first_ship=("date", "min"),
            last_ship=("date", "max"),
            total_amount=("amount_kzt", "sum"),
        )
    )
    outlet_orders["active_days"] = (max_date - outlet_orders["first_ship"]).dt.days.clip(lower=14)
    outlet_orders["monthly_revenue_kzt"] = outlet_orders["total_amount"] / outlet_orders["active_days"] * 30.4375

    # Выручка по группам для каждой точки
    grp_rev = (
        sales.groupby(["outlet_id", "sku_group"], as_index=False)["amount_kzt"]
        .sum()
        .pivot(index="outlet_id", columns="sku_group", values="amount_kzt")
        .reindex(index=outlet_ids, columns=groups, fill_value=0.0)
        .fillna(0.0)
    )
    row_sum = grp_rev.sum(axis=1).replace(0, np.nan)
    grp_shares = grp_rev.div(row_sum, axis=0).fillna(0.0)

    # Матрицы outlet x sku: units_per_month и gross_amount
    mat_upm = (
        pair_stats.pivot(index="outlet_id", columns="sku_id", values="units_per_month")
        .reindex(index=outlet_ids, columns=sku_ids, fill_value=0.0)
        .fillna(0.0)
    )
    mat_amt = (
        pair_stats.pivot(index="outlet_id", columns="sku_id", values="gross_amount")
        .reindex(index=outlet_ids, columns=sku_ids, fill_value=0.0)
        .fillna(0.0)
    )
    mat_log = np.log1p(mat_upm.values)

    # Косинусное сходство точек по профилю корзины
    dna_vec = np.hstack([grp_shares.values * 2.0, mat_log])
    norms = np.linalg.norm(dna_vec, axis=1, keepdims=True)
    dna_norm = np.divide(dna_vec, np.where(norms > 0, norms, 1.0))

    outlet_meta = outlets.set_index("outlet_id").reindex(outlet_ids).copy()
    outlet_meta = outlet_meta.join(outlet_orders.set_index("outlet_id"), how="left")
    outlet_meta["n_orders_total"] = outlet_meta["n_orders_total"].fillna(0).astype(int)
    outlet_meta["n_active_skus"] = outlet_meta["n_active_skus"].fillna(0).astype(int)
    outlet_meta["monthly_revenue_kzt"] = outlet_meta["monthly_revenue_kzt"].fillna(0.0)
    outlet_meta["total_amount"] = outlet_meta["total_amount"].fillna(0.0)
    outlet_meta["calibration_weight"] = outlet_meta["n_orders_total"] / (
        outlet_meta["n_orders_total"] + COLD_START_K
    )

    type_mean_shares = grp_shares.groupby(outlet_meta["type"].values).mean()

    sim_matrix = dna_norm @ dna_norm.T
    np.fill_diagonal(sim_matrix, -1.0)

    mature_mask = outlet_meta["n_orders_total"].values >= 5
    if mature_mask.sum() < 10:
        mature_mask = np.ones(len(outlet_ids), dtype=bool)

    sim_nbrs = sim_matrix.copy()
    sim_nbrs[:, ~mature_mask] = -1.0

    top_k = min(10, len(outlet_ids) - 1)
    top_idx = np.argpartition(-sim_nbrs, kth=top_k, axis=1)[:, :top_k]

    knn_pred_log = np.zeros_like(mat_log)
    smoothed_shares = grp_shares.values.copy()
    similar_outlets_map: dict[str, list[dict[str, Any]]] = {}

    for i, oid in enumerate(outlet_ids):
        nbrs = top_idx[i]
        sims = sim_nbrs[i, nbrs]
        order = np.argsort(-sims)
        nbrs = nbrs[order]
        sims = np.maximum(sims[order], 0.0)

        w = sims / sims.sum() if sims.sum() > 0 else np.ones(len(nbrs)) / len(nbrs)
        nbr_vals = mat_log[nbrs]
        has_val = (nbr_vals > 0).astype(float)
        denom = (w[:, None] * has_val).sum(axis=0)
        num = (w[:, None] * nbr_vals).sum(axis=0)
        knn_pred_log[i] = np.divide(num, denom, out=np.zeros(len(sku_ids)), where=denom > 0)

        cal_w = float(outlet_meta.iloc[i]["calibration_weight"])
        if outlet_meta.iloc[i]["n_orders_total"] == 0:
            t_name = outlet_meta.iloc[i]["type"]
            smoothed_shares[i] = (
                type_mean_shares.loc[t_name].values
                if t_name in type_mean_shares.index
                else np.ones(len(groups)) / len(groups)
            )
        else:
            nbr_share = (w[:, None] * grp_shares.values[nbrs]).sum(axis=0)
            smoothed_shares[i] = cal_w * grp_shares.values[i] + (1.0 - cal_w) * nbr_share

        similar_outlets_map[oid] = [
            {
                "outlet_id": outlet_ids[idx_n],
                "type": str(outlet_meta.loc[outlet_ids[idx_n], "type"]),
                "similarity": round(float(sc), 3),
                "monthly_revenue_kzt": round(float(outlet_meta.loc[outlet_ids[idx_n], "monthly_revenue_kzt"]), 0),
            }
            for idx_n, sc in zip(nbrs[:3], sims[:3])
        ]

    # SVD с аналитической поправкой leave-one-SKU-out (исключает само-утечку M[i, j])
    n_comp = min(SVD_COMPONENTS, min(mat_log.shape) - 1)
    svd = TruncatedSVD(n_components=n_comp, random_state=SEED)
    u_factors = svd.fit_transform(mat_log)  # U = M @ V
    v_factors = svd.components_.T           # V (ортонормированные столбцы)
    v_norm_sq = (v_factors ** 2).sum(axis=1)
    svd_recon_loo = np.clip((u_factors @ v_factors.T) - mat_log * v_norm_sq[None, :], 0.0, None)

    outlet_feat = outlet_meta.reset_index()
    for j in range(len(groups)):
        outlet_feat[f"share_{j}"] = smoothed_shares[:, j]
        outlet_feat[f"has_grp_{j}"] = (grp_rev.values[:, j] > 0).astype(float)
        outlet_feat[f"log_rev_grp_{j}"] = np.log1p(grp_rev.values[:, j])

    p_safe = np.clip(smoothed_shares, 1e-6, 1.0)
    outlet_feat["basket_entropy"] = -(p_safe * np.log(p_safe)).sum(axis=1)
    outlet_feat["log_monthly_rev"] = np.log1p(outlet_feat["monthly_revenue_kzt"])
    outlet_feat["area_m2"] = pd.to_numeric(outlet_feat["area_m2"], errors="coerce").fillna(
        pd.to_numeric(outlet_feat["area_m2"], errors="coerce").median()
    )
    outlet_feat["checkouts"] = pd.to_numeric(outlet_feat["checkouts"], errors="coerce").fillna(1.0)
    for k in range(n_comp):
        outlet_feat[f"svd_u_{k}"] = u_factors[:, k]

    sku_stats = (
        pair_stats.groupby("sku_id", as_index=False)
        .agg(
            sku_n_outlets=("outlet_id", "nunique"),
            sku_med_upm=("units_per_month", "median"),
            sku_mean_upm=("units_per_month", "mean"),
        )
    )
    sku_feat = skus.merge(sku_stats, on="sku_id", how="left")
    sku_feat["sku_n_outlets"] = sku_feat["sku_n_outlets"].fillna(0)
    sku_feat["sku_med_upm"] = sku_feat["sku_med_upm"].fillna(1.0)
    sku_feat["sku_mean_upm"] = sku_feat["sku_mean_upm"].fillna(1.0)
    sku_feat["winter_coef"] = sku_feat["sku_group"].map(seasonality).fillna(1.0)
    sku_feat["grp_idx"] = sku_feat["sku_group"].map({g: i for i, g in enumerate(groups)})

    v_df = pd.DataFrame(v_factors, columns=[f"svd_v_{k}" for k in range(n_comp)])
    v_df["sku_id"] = sku_ids
    sku_feat = sku_feat.merge(v_df, on="sku_id", how="left")

    return {
        "groups": groups,
        "outlet_ids": outlet_ids,
        "sku_ids": sku_ids,
        "outlet_feat": outlet_feat,
        "sku_feat": sku_feat,
        "grp_rev_mat": grp_rev.values,
        "total_amt_vec": outlet_meta["total_amount"].values,
        "mat_amt": mat_amt.values,
        "grp_shares": pd.DataFrame(smoothed_shares, index=outlet_ids, columns=groups),
        "knn_pred_log": pd.DataFrame(knn_pred_log, index=outlet_ids, columns=sku_ids),
        "svd_recon_loo": pd.DataFrame(svd_recon_loo, index=outlet_ids, columns=sku_ids),
        "similar_outlets": similar_outlets_map,
        "n_comp": n_comp,
    }


def build_pair_features(
    pairs_df: pd.DataFrame,
    dna: dict[str, Any],
    type_codes: dict[str, int],
    sku_codes: dict[str, int],
    district_codes: dict[str, int],
    exclude_self_amount: bool = False,
) -> tuple[pd.DataFrame, list[str]]:
    """
    Собирает матрицу признаков X.
    При exclude_self_amount=True (на обучении) вычитает выручку целевой пары из
    доли и оборота группы — чтобы распределение фичей совпадало с новыми постановками.
    """
    df = pairs_df[["outlet_id", "sku_id"]].copy()
    df = df.merge(dna["outlet_feat"], on="outlet_id", how="left")
    df = df.merge(dna["sku_feat"], on="sku_id", how="left")

    groups = dna["groups"]
    oid_to_i = {o: i for i, o in enumerate(dna["outlet_ids"])}
    sid_to_j = {s: j for j, s in enumerate(dna["sku_ids"])}
    oi = df["outlet_id"].map(oid_to_i).fillna(0).astype(int).values
    sj = df["sku_id"].map(sid_to_j).fillna(0).astype(int).values
    g_idx = df["grp_idx"].fillna(0).astype(int).values

    grp_rev_val = dna["grp_rev_mat"][oi, g_idx].copy()
    tot_amt_val = dna["total_amt_vec"][oi].copy()
    if exclude_self_amount:
        self_amt = dna["mat_amt"][oi, sj]
        grp_rev_val = np.maximum(0.0, grp_rev_val - self_amt)
        tot_amt_val = np.maximum(0.0, tot_amt_val - self_amt)

    df["target_grp_share"] = np.divide(grp_rev_val, tot_amt_val, out=np.zeros_like(grp_rev_val), where=tot_amt_val > 0)
    df["target_grp_has"] = (grp_rev_val > 0).astype(float)
    df["target_grp_log_rev"] = np.log1p(grp_rev_val)

    df["knn_pred_log"] = dna["knn_pred_log"].values[oi, sj]
    df["svd_recon_log"] = dna["svd_recon_loo"].values[oi, sj]

    df["type_code"] = df["type"].map(type_codes).fillna(-1).astype(int)
    df["sku_code"] = df["sku_id"].map(sku_codes).fillna(-1).astype(int)
    df["district_code"] = df["district"].map(district_codes).fillna(-1).astype(int)
    df["is_ka_int"] = df["is_key_account"].astype(int)

    n_comp = dna["n_comp"]
    feature_cols = (
        [
            "target_grp_share", "target_grp_has", "target_grp_log_rev",
            "knn_pred_log", "svd_recon_log",
            "log_monthly_rev", "n_active_skus", "n_orders_total",
            "calibration_weight", "basket_entropy",
            "area_m2", "checkouts", "is_ka_int",
            "type_code", "sku_code", "grp_idx", "district_code",
            "price_kzt", "weight_kg", "min_pack",
            "sku_n_outlets", "sku_med_upm", "sku_mean_upm", "winter_coef",
        ]
        + [f"share_{j}" for j in range(len(groups))]
        + [f"svd_u_{k}" for k in range(n_comp)]
        + [f"svd_v_{k}" for k in range(n_comp)]
    )
    return df[feature_cols].fillna(0.0), feature_cols


# =============================================================================
# ЭТАП 3. ПРОГНОЗ ПРОДАЖ (S1): АНСАМБЛЬ + OOF-КАЛИБРОВКА ПЕРЕКОСА ВЫБОРА
# =============================================================================
def fit_predict_s1(
    pair_stats: pd.DataFrame,
    val_pairs: pd.DataFrame,
    test_pairs: pd.DataFrame,
    dna: dict[str, Any],
) -> dict[str, Any]:
    """Ансамбль LightGBM (L1 на ln(1+y)) + Ridge с OOF-калибровкой перекоса выбора."""
    type_codes = {v: i for i, v in enumerate(sorted(dna["outlet_feat"]["type"].astype(str).unique()))}
    sku_codes = {v: i for i, v in enumerate(dna["sku_ids"])}
    district_codes = {v: i for i, v in enumerate(sorted(dna["outlet_feat"]["district"].astype(str).unique()))}

    train_df = pair_stats[pair_stats["units_per_month"] > 0].merge(
        dna["sku_feat"][["sku_id", "sku_group", "winter_coef"]], on="sku_id", how="left"
    )
    train_df["y_winter"] = train_df["units_per_month"] * train_df["winter_coef"].fillna(1.0)
    X_train, _ = build_pair_features(
        train_df, dna, type_codes, sku_codes, district_codes, exclude_self_amount=True
    )
    y_train_log = np.log1p(train_df["y_winter"].values)

    grid_df = pd.MultiIndex.from_product(
        [dna["outlet_ids"], dna["sku_ids"]], names=["outlet_id", "sku_id"]
    ).to_frame(index=False)
    X_grid, _ = build_pair_features(grid_df, dna, type_codes, sku_codes, district_codes, exclude_self_amount=False)
    X_val, _ = build_pair_features(val_pairs, dna, type_codes, sku_codes, district_codes, exclude_self_amount=False)
    X_test, _ = build_pair_features(test_pairs, dna, type_codes, sku_codes, district_codes, exclude_self_amount=False)

    # 1) Градиентный бустинг (5-fold GroupKFold по outlet_id)
    gkf = GroupKFold(n_splits=5)
    val_gbm = np.zeros(len(X_val))
    test_gbm = np.zeros(len(X_test))
    grid_gbm = np.zeros(len(X_grid))

    for fold, (tr_idx, va_idx) in enumerate(gkf.split(X_train, y_train_log, train_df["outlet_id"].values)):
        if HAS_LGB:
            model = lgb.LGBMRegressor(
                objective="regression_l1",
                n_estimators=600,
                learning_rate=0.04,
                num_leaves=31,
                max_depth=6,
                min_child_samples=40,
                subsample=0.8,
                colsample_bytree=0.8,
                random_state=SEED + fold,
                seed=SEED + fold,
                deterministic=True,
                force_col_wise=True,
                num_threads=4,
                n_jobs=4,
                verbose=-1,
            )
            model.fit(
                X_train.iloc[tr_idx], y_train_log[tr_idx],
                eval_set=[(X_train.iloc[va_idx], y_train_log[va_idx])],
                callbacks=[lgb.early_stopping(40, verbose=False)],
            )
        else:
            model = HistGradientBoostingRegressor(
                loss="absolute_error",
                max_iter=300,
                learning_rate=0.05,
                max_depth=6,
                min_samples_leaf=40,
                random_state=SEED + fold,
            )
            model.fit(X_train.iloc[tr_idx], y_train_log[tr_idx])

        val_gbm += model.predict(X_val) / 5.0
        test_gbm += model.predict(X_test) / 5.0
        grid_gbm += model.predict(X_grid) / 5.0

    # 2) Ridge-регрессия для гладкой экстраполяции
    scaler = StandardScaler()
    X_tr_s = scaler.fit_transform(X_train)
    ridge = Ridge(alpha=25.0, random_state=SEED)
    ridge.fit(X_tr_s, y_train_log)

    val_ridge = ridge.predict(scaler.transform(X_val))
    test_ridge = ridge.predict(scaler.transform(X_test))
    grid_ridge = ridge.predict(scaler.transform(X_grid))

    w_gbm = 0.85
    val_raw_log = w_gbm * val_gbm + (1.0 - w_gbm) * val_ridge
    test_raw_log = w_gbm * test_gbm + (1.0 - w_gbm) * test_ridge
    grid_raw_log = w_gbm * grid_gbm + (1.0 - w_gbm) * grid_ridge

    has_val_target = "units_per_month" in val_pairs.columns and val_pairs["units_per_month"].notna().any()
    val_meta = val_pairs.merge(
        dna["outlet_feat"][["outlet_id", "type", "is_key_account", "calibration_weight"]], on="outlet_id", how="left"
    ).merge(dna["sku_feat"][["sku_id", "sku_group", "name", "price_kzt"]], on="sku_id", how="left")

    sigma_by_group: dict[str, float] = {}
    model_report: dict[str, Any] = {}

    if has_val_target:
        y_val = val_meta["units_per_month"].values.astype(float)
        y_val_log = np.log1p(np.maximum(y_val, 0.0))

        # Подбор веса ансамбля
        best_w, best_fe = 0.85, 1e9
        for cand_w in [0.65, 0.75, 0.85, 0.92, 1.0]:
            bl = cand_w * val_gbm + (1.0 - cand_w) * val_ridge
            fe = fold_error(y_val, np.expm1(np.clip(bl, 0.0, None)))
            if fe < best_fe:
                best_fe, best_w = fe, cand_w
        w_gbm = best_w
        val_raw_log = w_gbm * val_gbm + (1.0 - w_gbm) * val_ridge
        test_raw_log = w_gbm * test_gbm + (1.0 - w_gbm) * test_ridge
        grid_raw_log = w_gbm * grid_gbm + (1.0 - w_gbm) * grid_ridge

        # OOF-калибровка перекоса выбора по (KA / тип точки) и товарной группе
        kf = KFold(n_splits=5, shuffle=True, random_state=SEED)
        val_cal_log = np.zeros_like(val_raw_log)
        val_meta["seg"] = np.where(val_meta["is_key_account"], "KA", val_meta["type"].astype(str))
        residuals_all = y_val_log - val_raw_log

        for tr_i, va_i in kf.split(val_meta):
            tr_df = pd.DataFrame({
                "seg": val_meta["seg"].values[tr_i],
                "grp": val_meta["sku_group"].values[tr_i],
                "res": residuals_all[tr_i],
            })
            g_sh = float(tr_df["res"].median())
            s_agg = tr_df.groupby("seg")["res"].agg(["median", "count"])
            s_map = ((s_agg["median"] * s_agg["count"] + g_sh * 20.0) / (s_agg["count"] + 20.0)).to_dict()
            tr_df["res2"] = tr_df["res"] - tr_df["seg"].map(s_map).fillna(g_sh)
            gr_agg = tr_df.groupby("grp")["res2"].agg(["median", "count"])
            gr_map = ((gr_agg["median"] * gr_agg["count"]) / (gr_agg["count"] + 30.0)).to_dict()

            va_sh = (
                pd.Series(val_meta["seg"].values[va_i]).map(s_map).fillna(g_sh).values
                + pd.Series(val_meta["sku_group"].values[va_i]).map(gr_map).fillna(0.0).values
            )
            val_cal_log[va_i] = val_raw_log[va_i] + va_sh

        full_df = pd.DataFrame({
            "seg": val_meta["seg"].values,
            "grp": val_meta["sku_group"].values,
            "res": residuals_all,
        })
        global_shift = float(full_df["res"].median())
        seg_agg = full_df.groupby("seg")["res"].agg(["median", "count"])
        seg_map = ((seg_agg["median"] * seg_agg["count"] + global_shift * 20.0) / (seg_agg["count"] + 20.0)).to_dict()
        full_df["res2"] = full_df["res"] - full_df["seg"].map(seg_map).fillna(global_shift)
        grp_agg = full_df.groupby("grp")["res2"].agg(["median", "count"])
        grp_map = ((grp_agg["median"] * grp_agg["count"]) / (grp_agg["count"] + 30.0)).to_dict()

        def apply_shift(df_pairs: pd.DataFrame, raw_log: np.ndarray) -> np.ndarray:
            m = df_pairs[["outlet_id", "sku_id"]].merge(
                dna["outlet_feat"][["outlet_id", "type", "is_key_account", "calibration_weight"]], on="outlet_id", how="left"
            ).merge(dna["sku_feat"][["sku_id", "sku_group"]], on="sku_id", how="left")
            seg = np.where(m["is_key_account"], "KA", m["type"].astype(str))
            sh = (
                pd.Series(seg).map(seg_map).fillna(global_shift).values
                + m["sku_group"].map(grp_map).fillna(0.0).values
            )
            return np.clip(raw_log + sh, 0.0, None)

        test_cal_log = apply_shift(test_pairs, test_raw_log)
        grid_cal_log = apply_shift(grid_df, grid_raw_log)
        val_pred = np.expm1(np.clip(val_cal_log, 0.0, None))

        val_err_log = y_val_log - np.clip(val_cal_log, 0.0, None)
        for grp in dna["groups"]:
            mg = val_meta["sku_group"].values == grp
            sigma_by_group[grp] = float(np.std(val_err_log[mg])) if mg.sum() > 10 else 0.75

        by_group = [
            {
                "sku_group": grp,
                "n_pairs": int((val_meta["sku_group"].values == grp).sum()),
                "fold_error": round(
                    fold_error(
                        y_val[val_meta["sku_group"].values == grp],
                        val_pred[val_meta["sku_group"].values == grp],
                    ), 3
                ),
                "wape": round(
                    wape(
                        y_val[val_meta["sku_group"].values == grp],
                        val_pred[val_meta["sku_group"].values == grp],
                    ), 3
                ),
            }
            for grp in dna["groups"]
            if (val_meta["sku_group"].values == grp).sum() > 0
        ]

        abs_log_err = np.abs(y_val_log - np.clip(val_cal_log, 0.0, None))
        top3_errors = []
        for idx_w in np.argsort(-abs_log_err)[:3]:
            row_w = val_meta.iloc[idx_w]
            pred_w = float(val_pred[idx_w])
            act_w = float(y_val[idx_w])
            top3_errors.append({
                "outlet_id": str(row_w["outlet_id"]),
                "sku_id": str(row_w["sku_id"]),
                "sku_name": str(row_w["name"]),
                "outlet_type": "KA" if row_w["is_key_account"] else str(row_w["type"]),
                "sku_group": str(row_w["sku_group"]),
                "predicted_units": round(pred_w, 1),
                "actual_units": round(act_w, 1),
                "fold_error": round(float(np.exp(abs_log_err[idx_w])), 2),
                "direction": "over" if pred_w > act_w else "under",
            })

        val_meta["history"] = np.where(val_meta["calibration_weight"] < 0.6, "short", "other")
        def diagnostic_by(field, label):
            return [{label: str(k), **diagnostic_metric(y_val[val_meta[field].values == k], val_pred[val_meta[field].values == k])}
                    for k in sorted(val_meta[field].unique())]
        model_report = {
            "bias_before_fold_error": round(fold_error(y_val, np.expm1(np.clip(val_raw_log, 0, None))), 4),
            "val_by_type": diagnostic_by("seg", "category"),
            "val_by_history": diagnostic_by("history", "history"),
            "engine": "LightGBM + Ridge" if HAS_LGB else "HistGradientBoosting + Ridge",
            "ensemble_weight_gbm": w_gbm,
            "val_overall_fold_error": round(fold_error(y_val, val_pred), 4),
            "val_overall_wape": round(wape(y_val, val_pred), 4),
            "val_by_group": by_group,
            "top3_errors": top3_errors,
            "selection_bias_shifts_log": {str(k): round(float(v), 3) for k, v in seg_map.items()},
        }
    else:
        test_cal_log = np.clip(test_raw_log, 0.0, None)
        grid_cal_log = np.clip(grid_raw_log, 0.0, None)
        sigma_by_group = {grp: 0.75 for grp in dna["groups"]}
        model_report = {"note": "В val_pairs отсутствует фактический таргет — калибровка пропущена"}

    grid_df["pred_log"] = grid_cal_log
    grid_df["units_per_month"] = np.expm1(grid_cal_log)

    forecast_df = test_pairs[["outlet_id", "sku_id"]].copy()
    # Формат кейса: прогноз среднего за январь–февраль, кратный 0.5 шт.
    test_units = np.maximum(0.0, np.expm1(test_cal_log))
    forecast_df["units_per_month"] = np.round(test_units * 2.0) / 2.0

    return {
        "forecast": forecast_df,
        "grid_pred": grid_df,
        "sigma_by_group": sigma_by_group,
        "model_report": model_report,
    }


# =============================================================================
# ЭТАП 4. ИНТЕРПРЕТИРУЕМЫЕ КАТЕГОРИИ (S2) + ТЕСТ УСТОЙЧИВОСТИ
# =============================================================================
def _fit_sku_trees(
    base: pd.DataFrame,
    labels_4: list[str],
) -> tuple[pd.DataFrame, dict[str, tuple[DecisionTreeRegressor, dict[int, str]]]]:
    """Строит неглубокое дерево на 3 бизнес-признаках на каждый SKU."""
    out_parts = []
    trees: dict[str, tuple[DecisionTreeRegressor, dict[int, str]]] = {}

    for sku_id, sdf in base.groupby("sku_id", sort=False):
        sdf = sdf.copy()
        sdf["category"] = "Базовый спрос"
        ka_mask = sdf["is_key_account"].values
        sdf.loc[ka_mask, "category"] = "KA"

        non_ka = sdf[~ka_mask]
        if len(non_ka) >= 60:
            X_tree = non_ka[["target_grp_share", "log_monthly_rev", "type_code"]].fillna(0.0).values
            y_tree = non_ka["pred_log"].values
            tree = DecisionTreeRegressor(
                max_depth=2,
                min_samples_leaf=max(20, int(len(non_ka) * 0.10)),
                random_state=SEED,
            )
            tree.fit(X_tree, y_tree)
            leaves = tree.apply(X_tree)
            ordered_leaves = pd.Series(y_tree).groupby(leaves).mean().sort_values().index.tolist()

            if len(ordered_leaves) == 4:
                leaf_to_name = dict(zip(ordered_leaves, labels_4))
            elif len(ordered_leaves) == 3:
                leaf_to_name = dict(zip(ordered_leaves, ["Минимальный спрос", "Базовый спрос", "Топ-потенциал"]))
            else:
                leaf_to_name = {lf: f"Сегмент {i + 1}" for i, lf in enumerate(ordered_leaves)}

            sdf.loc[~ka_mask, "category"] = pd.Series(leaves, index=non_ka.index).map(leaf_to_name).values
            trees[str(sku_id)] = (tree, leaf_to_name)

        out_parts.append(sdf[["outlet_id", "sku_id", "category"]])

    res = pd.concat(out_parts, ignore_index=True).sort_values(["outlet_id", "sku_id"]).reset_index(drop=True)
    return res, trees


def build_categories_s2(
    grid_pred: pd.DataFrame,
    dna: dict[str, Any],
    val_pairs: pd.DataFrame | None = None,
) -> tuple[pd.DataFrame, dict[str, Any], dict[str, tuple[DecisionTreeRegressor, dict[int, str]]]]:
    """Отдельный сегмент KA + 3-4 понятные категории на каждый SKU."""
    labels_4 = ["Нет профильной полки", "Базовый спрос", "Уверенный спрос", "Топ-потенциал"]
    type_codes = {v: i for i, v in enumerate(sorted(dna["outlet_feat"]["type"].astype(str).unique()))}

    base = grid_pred.merge(
        dna["outlet_feat"][
            ["outlet_id", "is_key_account", "log_monthly_rev", "type"]
            + [f"share_{j}" for j in range(len(dna["groups"]))]
        ],
        on="outlet_id",
        how="left",
    ).merge(dna["sku_feat"][["sku_id", "grp_idx"]], on="sku_id", how="left")

    base["type_code"] = base["type"].map(type_codes).fillna(-1).astype(int)
    share_mat = base[[f"share_{j}" for j in range(len(dna["groups"]))]].values
    base["target_grp_share"] = share_mat[np.arange(len(base)), base["grp_idx"].astype(int).values]

    categories_df, trees = _fit_sku_trees(base, labels_4)
    cat_summary = {
        "total_rows": int(len(categories_df)),
        "unique_categories_per_sku_min": int(categories_df.groupby("sku_id")["category"].nunique().min()),
        "unique_categories_per_sku_max": int(categories_df.groupby("sku_id")["category"].nunique().max()),
        "distribution": categories_df["category"].value_counts().to_dict(),
    }
    if val_pairs is not None and "units_per_month" in val_pairs:
        variants = []
        # Proxy: medians of true validation targets from the other folds; not the hidden score.
        # Grid predictions already use the full calibration set, so this is descriptive, not independent.
        for n in (3, 4, 5):
            if n == 4:
                candidate = categories_df.copy()
            else:
                parts = []
                for sku, sdf in base.groupby("sku_id", sort=False):
                    sdf = sdf.copy()
                    sdf["category"] = "KA"
                    mask = ~sdf["is_key_account"].astype(bool)
                    x = sdf.loc[mask, ["target_grp_share", "log_monthly_rev", "type_code"]].fillna(0)
                    if len(x):
                        tree = DecisionTreeRegressor(max_leaf_nodes=n, min_samples_leaf=max(20, int(len(x)*.1)), random_state=SEED)
                        tree.fit(x, sdf.loc[mask, "pred_log"])
                        sdf.loc[mask, "category"] = [f"leaf-{leaf}" for leaf in tree.apply(x)]
                    parts.append(sdf[["outlet_id", "sku_id", "category"]])
                candidate = pd.concat(parts, ignore_index=True)
            v = val_pairs.merge(candidate, on=["outlet_id", "sku_id"], how="inner").reset_index(drop=True)
            if len(v) >= 5:
                pred = np.zeros(len(v))
                for tr, te in KFold(n_splits=5, shuffle=True, random_state=SEED).split(v):
                    train, test = v.iloc[tr], v.iloc[te]
                    med = train.groupby(["sku_id", "category"])["units_per_month"].median().rename("cat_med")
                    sku_med = train.groupby("sku_id")["units_per_month"].median().rename("sku_med")
                    q = test.merge(med, on=["sku_id", "category"], how="left").merge(sku_med, on="sku_id", how="left")
                    pred[te] = q["cat_med"].fillna(q["sku_med"]).fillna(train["units_per_month"].median()).values
                variants.append({"non_ka_categories": n, **diagnostic_metric(v["units_per_month"], pred)})
        cat_summary["category_variants"] = variants
    return categories_df, cat_summary, trees


def evaluate_category_stability(
    sales: pd.DataFrame,
    outlets: pd.DataFrame,
    skus: pd.DataFrame,
    full_categories: pd.DataFrame,
    trees: dict[str, tuple[DecisionTreeRegressor, dict[int, str]]],
) -> dict[str, float]:
    """
    Тест устойчивости: пересчитывает профили корзины точек без последних 30 дней
    и прогоняет их через те же правила сегментации (для отчёта method.md).
    """
    cutoff = sales["date"].max() - pd.Timedelta(days=30)
    sub_sales = sales[sales["date"] <= cutoff].copy()
    if len(sub_sales) < 100 or not trees:
        return {"same_category_share": 1.0, "mean_ari": 1.0}

    groups = sorted(skus["sku_group"].unique().tolist())
    outlet_ids = sorted(outlets["outlet_id"].unique().tolist())
    grp_rev = (
        sub_sales.groupby(["outlet_id", "sku_group"], as_index=False)["amount_kzt"]
        .sum()
        .pivot(index="outlet_id", columns="sku_group", values="amount_kzt")
        .reindex(index=outlet_ids, columns=groups, fill_value=0.0)
        .fillna(0.0)
    )
    row_sum = grp_rev.sum(axis=1).replace(0, np.nan)
    grp_shares = grp_rev.div(row_sum, axis=0).fillna(0.0)

    sub_orders = sub_sales.groupby("outlet_id", as_index=False).agg(
        first_ship=("date", "min"), total_amount=("amount_kzt", "sum")
    )
    sub_orders["active_days"] = (cutoff - sub_orders["first_ship"]).dt.days.clip(lower=14)
    sub_orders["log_monthly_rev"] = np.log1p(sub_orders["total_amount"] / sub_orders["active_days"] * 30.4375)

    type_codes = {v: i for i, v in enumerate(sorted(outlets["type"].astype(str).unique()))}
    o_meta = outlets.set_index("outlet_id").reindex(outlet_ids).join(
        sub_orders.set_index("outlet_id")[["log_monthly_rev"]], how="left"
    )
    o_meta["log_monthly_rev"] = o_meta["log_monthly_rev"].fillna(0.0)
    o_meta["type_code"] = o_meta["type"].astype(str).map(type_codes).fillna(-1).astype(int)
    ka_mask = o_meta["is_key_account"].values

    same_rates, aris = [], []
    for sku_id, sdf in full_categories.groupby("sku_id"):
        if str(sku_id) not in trees:
            continue
        tree, leaf_to_name = trees[str(sku_id)]
        grp = skus.loc[skus["sku_id"] == sku_id, "sku_group"].iloc[0]
        sdf = sdf.set_index("outlet_id").reindex(outlet_ids)

        pred_cat = np.where(ka_mask, "KA", "Базовый спрос").astype(object)
        X_sub = np.column_stack([
            grp_shares[grp].values[~ka_mask],
            o_meta["log_monthly_rev"].values[~ka_mask],
            o_meta["type_code"].values[~ka_mask],
        ])
        leaves = tree.apply(X_sub)
        pred_cat[~ka_mask] = [leaf_to_name.get(int(lf), "Базовый спрос") for lf in leaves]

        same_rates.append(float(np.mean(pred_cat == sdf["category"].values)))
        aris.append(float(adjusted_rand_score(sdf["category"].values, pred_cat)))

    return {
        "same_category_share": round(float(np.mean(same_rates)), 4),
        "mean_ari": round(float(np.mean(aris)), 4),
    }


# =============================================================================
# ЭТАП 5. УМНЫЙ ПЛАН ДЛЯ ТП (S3): CURRENT, ДО 15 NEW, DO_NOT_SELL
# =============================================================================
def build_plan_s3(
    grid_pred: pd.DataFrame,
    pair_stats: pd.DataFrame,
    dna: dict[str, Any],
    val_pairs: pd.DataFrame,
    sigma_by_group: dict[str, float],
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """
    Формирует plan.csv:
      - do_not_sell: зависло после 1-й отгрузки >60 дн. ИЛИ выпало из личного ритма >2.5x
      - current: активный ассортимент с зимней сезонностью
      - new: до 15 лучших постановок на ТП по EV с учётом вероятности окупить min_pack
    """
    outlets_info = dna["outlet_feat"][["outlet_id", "rep_id", "type", "is_key_account", "district"]]
    skus_info = dna["sku_feat"][["sku_id", "name", "sku_group", "price_kzt", "weight_kg", "min_pack", "winter_coef"]]

    # 1) DO_NOT_SELL и CURRENT
    ps = pair_stats.merge(outlets_info, on="outlet_id", how="left").merge(skus_info, on="sku_id", how="left")
    # Для плана текущими считаются только отгрузки внутри 12-месячного окна.
    ps = ps[ps["days_since_last"] <= 365].copy()
    ps["median_gap_days"] = ps["median_gap_days"].fillna(30.0)

    is_stalled_first = (ps["n_orders"] == 1) & (ps["days_since_last"] > STALLED_FIRST_DAYS)
    is_broken_cadence = (ps["n_orders"] >= 2) & (
        ps["days_since_last"] > np.maximum(CADENCE_MIN_DAYS, CADENCE_MULT * ps["median_gap_days"])
    )
    is_dns = is_stalled_first | is_broken_cadence

    dns_df = ps[is_dns].copy()
    dns_df["action"] = "do_not_sell"
    dns_df["units"] = 0.0
    dns_df["amount_kzt"] = 0.0
    dns_df["kg"] = 0.0
    dns_df["reason"] = np.where(
        is_stalled_first[is_dns],
        "Зависло после 1-й отгрузки: нет повтора " + dns_df["days_since_last"].astype(int).astype(str) + " дн.",
        "Нарушен личный ритм заказов: пауза " + dns_df["days_since_last"].astype(int).astype(str)
        + " дн. при обычном интервале " + dns_df["median_gap_days"].round(0).astype(int).astype(str) + " дн.",
    )
    dns_df["prob_pass_min_pack"] = 0.0
    dns_df["expected_value_kzt"] = 0.0

    cur_df = ps[~is_dns].copy()
    cur_df["action"] = "current"
    cur_df["units"] = np.round(cur_df["units_per_month"] * cur_df["winter_coef"].fillna(1.0), 2)
    cur_df["amount_kzt"] = np.round(cur_df["units"] * cur_df["price_kzt"], 2)
    cur_df["kg"] = np.round(cur_df["units"] * cur_df["weight_kg"], 3)
    cur_df["reason"] = "Текущий ассортимент с учётом зимней сезонности (" + cur_df["winter_coef"].round(2).astype(str) + "x)"
    cur_df["prob_pass_min_pack"] = 1.0
    cur_df["expected_value_kzt"] = cur_df["amount_kzt"]

    # 2) NEW (до 15 на каждого ТП)
    recent_pairs = pair_stats[pair_stats["days_since_last"] <= 365]
    forbidden = set(zip(recent_pairs["outlet_id"], recent_pairs["sku_id"])) | set(
        zip(val_pairs["outlet_id"], val_pairs["sku_id"])
    )

    cand = grid_pred.copy()
    cand["_key"] = list(zip(cand["outlet_id"], cand["sku_id"]))
    cand = cand[~cand["_key"].isin(forbidden)].drop(columns=["_key"])
    cand = cand.merge(outlets_info, on="outlet_id", how="left").merge(skus_info, on="sku_id", how="left")

    grp_shares_long = (
        dna["grp_shares"].reset_index().rename(columns={"index": "outlet_id"})
        .melt(id_vars="outlet_id", var_name="sku_group", value_name="grp_share")
    )
    cand = cand.merge(grp_shares_long, on=["outlet_id", "sku_group"], how="left")
    cand["grp_share"] = cand["grp_share"].fillna(0.0)

    # Вероятность продать >= 1 min_pack за 2 месяца (units_per_month >= min_pack / 2)
    sigma_vec = cand["sku_group"].map(sigma_by_group).fillna(0.75).clip(lower=0.25).values
    thresh_log = np.log1p(cand["min_pack"].values / 2.0)
    cand["prob_pass_min_pack"] = np.clip(1.0 - norm.cdf((thresh_log - cand["pred_log"].values) / sigma_vec), 0.01, 0.99)

    expected_rev = cand["units_per_month"] * cand["price_kzt"]
    pack_cost = cand["min_pack"] * cand["price_kzt"]
    cand["expected_value_kzt"] = (
        cand["prob_pass_min_pack"] * expected_rev
        - (1.0 - cand["prob_pass_min_pack"]) * LAMBDA_PENALTY * pack_cost
    )

    selected_rows = []
    for _, rdf in cand.groupby("rep_id", sort=True):
        pool = rdf[(rdf["expected_value_kzt"] > 0) & (rdf["prob_pass_min_pack"] >= MIN_PROB_PASS)].sort_values(
            "expected_value_kzt", ascending=False
        )
        picked = []
        outlet_cnt: dict[str, int] = {}
        sku_cnt: dict[str, int] = {}

        for row in pool.itertuples(index=False):
            if len(picked) >= NEW_LIMIT_PER_REP:
                break
            if outlet_cnt.get(row.outlet_id, 0) >= MAX_NEW_PER_OUTLET:
                continue
            if sku_cnt.get(row.sku_id, 0) >= MAX_NEW_PER_SKU_REP:
                continue
            picked.append(row)
            outlet_cnt[row.outlet_id] = outlet_cnt.get(row.outlet_id, 0) + 1
            sku_cnt[row.sku_id] = sku_cnt.get(row.sku_id, 0) + 1

        if len(picked) < NEW_LIMIT_PER_REP:
            picked_keys = {(r.outlet_id, r.sku_id) for r in picked}
            for row in pool.itertuples(index=False):
                if len(picked) >= NEW_LIMIT_PER_REP:
                    break
                if (row.outlet_id, row.sku_id) not in picked_keys:
                    picked.append(row)

        if picked:
            selected_rows.append(pd.DataFrame(picked))

    common_cols = ["rep_id", "outlet_id", "sku_id", "action", "units", "amount_kzt", "kg", "reason"]
    meta_cols = common_cols + ["prob_pass_min_pack", "expected_value_kzt"]

    if selected_rows:
        new_df = pd.concat(selected_rows, ignore_index=True)
        new_df["action"] = "new"
        new_df["units"] = np.round(new_df["units_per_month"], 2)
        new_df["amount_kzt"] = np.round(new_df["units"] * new_df["price_kzt"], 2)
        new_df["kg"] = np.round(new_df["units"] * new_df["weight_kg"], 3)
        new_df["reason"] = [
            f"{'Сеть KA' if ka else otype}: доля группы «{grp}» {int(round(sh * 100))}%, "
            f"прогноз {u:.0f} шт/мес (шанс окупить min_pack {int(round(p * 100))}%)"
            for ka, otype, grp, sh, u, p in zip(
                new_df["is_key_account"], new_df["type"], new_df["sku_group"],
                new_df["grp_share"], new_df["units"], new_df["prob_pass_min_pack"]
            )
        ]
        new_part = new_df[meta_cols]
    else:
        new_part = pd.DataFrame(columns=meta_cols)

    plan_meta = pd.concat([new_part, cur_df[meta_cols], dns_df[meta_cols]], ignore_index=True)
    plan_meta = plan_meta.sort_values(["rep_id", "action", "amount_kzt"], ascending=[True, True, False]).reset_index(drop=True)
    return plan_meta[common_cols].copy(), plan_meta


# =============================================================================
# ЭТАП 6. ПРОВЕРКИ И ЭКСПОРТ ВИТРИНЫ
# =============================================================================
def validate_outputs(
    categories: pd.DataFrame,
    forecast: pd.DataFrame,
    plan: pd.DataFrame,
    test_pairs: pd.DataFrame,
    val_pairs: pd.DataFrame,
    pair_stats: pd.DataFrame,
) -> None:
    assert len(forecast) == len(test_pairs), f"forecast rows {len(forecast)} != test_pairs {len(test_pairs)}"
    assert (forecast["outlet_id"].values == test_pairs["outlet_id"].values).all(), "forecast outlet_id order mismatch"
    assert (forecast["sku_id"].values == test_pairs["sku_id"].values).all(), "forecast sku_id order mismatch"
    assert not forecast["units_per_month"].isna().any(), "NaN found in forecast.csv"
    assert np.isfinite(forecast["units_per_month"]).all(), "Inf found in forecast.csv"
    assert (forecast["units_per_month"] >= 0).all(), "Negative values in forecast.csv"
    assert not categories["category"].isna().any(), "NaN found in categories.csv"
    assert not categories.duplicated(["outlet_id", "sku_id"]).any(), "Duplicate outlet/SKU in categories.csv"
    assert len(categories) == categories[["outlet_id", "sku_id"]].drop_duplicates().shape[0]
    assert categories.groupby("sku_id")["category"].nunique().max() <= 7, "More than 7 categories for a SKU"
    assert np.allclose(forecast["units_per_month"] * 2, np.round(forecast["units_per_month"] * 2)), (
        "forecast units_per_month must be multiples of 0.5"
    )

    new_part = plan[plan["action"] == "new"]
    if len(new_part) > 0:
        max_new = int(new_part.groupby("rep_id").size().max())
        assert max_new <= NEW_LIMIT_PER_REP, f"Exceeded {NEW_LIMIT_PER_REP} new per rep ({max_new})"
        new_keys = set(zip(new_part["outlet_id"], new_part["sku_id"]))
        assert len(new_keys & set(zip(val_pairs["outlet_id"], val_pairs["sku_id"]))) == 0, "Overlap with val_pairs!"
        recent_pairs = pair_stats[pair_stats["days_since_last"] <= 365]
        assert len(new_keys & set(zip(recent_pairs["outlet_id"], recent_pairs["sku_id"]))) == 0, (
            "new contains a pair shipped within the last 12 months"
        )


def export_web_json(
    out_path: Path,
    dna: dict[str, Any],
    plan_meta: pd.DataFrame,
    reps: pd.DataFrame,
    clean_stats: dict[str, Any],
    seasonality: dict[str, float],
    model_report: dict[str, Any],
    cat_summary: dict[str, Any],
    stability: dict[str, float],
) -> None:
    """Компактная витрина JSON (~2-4 МБ) для backend/src/seed.ts -> Supabase."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    grp_shares = dna["grp_shares"]

    outlets_export = [
        {
            "outlet_id": row.outlet_id,
            "monthly_revenue_kzt": round(float(row.monthly_revenue_kzt), 2),
            "n_orders_total": int(row.n_orders_total),
            "n_active_skus": int(row.n_active_skus),
            "calibration_weight": round(float(row.calibration_weight), 3),
            "basket_shares": {g: round(float(grp_shares.loc[row.outlet_id, g]), 4) for g in dna["groups"]},
            "similar_outlets": dna["similar_outlets"].get(row.outlet_id, []),
        }
        for row in dna["outlet_feat"].itertuples(index=False)
    ]

    new_meta = plan_meta[plan_meta["action"] == "new"][
        ["rep_id", "outlet_id", "sku_id", "prob_pass_min_pack", "expected_value_kzt"]
    ].copy()
    new_meta["prob_pass_min_pack"] = new_meta["prob_pass_min_pack"].round(4)
    new_meta["expected_value_kzt"] = new_meta["expected_value_kzt"].round(2)

    plan_sv = plan_meta.merge(reps[["rep_id", "supervisor_id"]], on="rep_id", how="left")
    sv_summary = (
        plan_sv.groupby(["supervisor_id", "action"], as_index=False)
        .agg(n_items=("sku_id", "size"), units=("units", "sum"), amount_kzt=("amount_kzt", "sum"), kg=("kg", "sum"))
        .to_dict(orient="records")
    )

    payload = {
        "generated_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "clean_stats": clean_stats,
        "winter_seasonality": {k: round(v, 4) for k, v in seasonality.items()},
        "model_report": {
            **model_report,
            "category_summary": cat_summary,
            "category_stability_minus_30d": stability,
            "supervisor_summary": sv_summary,
        },
        "outlets_enrichment": outlets_export,
        "plan_new_meta": new_meta.to_dict(orient="records"),
    }
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)


def main() -> None:
    t0 = time.time()
    invalid_files = [
        DATA / name
        for name in REQUIRED_DATA_FILES
        if not (DATA / name).is_file() or (DATA / name).stat().st_size == 0
    ]
    if invalid_files:
        details = "\n".join(f"  - {path}" for path in invalid_files)
        raise SystemExit(
            "Не удалось запустить ML: входные CSV отсутствуют или пусты:\n"
            f"{details}\nЗаполните эти файлы реальными данными в папке data и запустите снова."
        )

    OUT_SUBMISSION.mkdir(parents=True, exist_ok=True)
    print(f"[0/6] Загрузка данных из {DATA.resolve()} (seed={SEED}, LightGBM={HAS_LGB})...")

    raw = {
        "outlets": pd.read_csv(DATA / "outlets.csv"),
        "skus": pd.read_csv(DATA / "skus.csv"),
        "reps": pd.read_csv(DATA / "reps.csv"),
        "shipments": pd.read_csv(DATA / "shipments.csv"),
        "val_pairs": pd.read_csv(DATA / "val_pairs.csv"),
        "test_pairs": pd.read_csv(DATA / "test_pairs.csv"),
    }
    data = standardize_columns(raw)

    print("[1/6] Очистка отгрузок (дубли, возвраты, восстановление units)...")
    sales, returns, pair_stats, clean_stats = clean_shipments(data["shipments"], data["skus"], data["outlets"])
    print(
        f"      Убрано дублей: {clean_stats['duplicates_removed']:,} | "
        f"Возвратов: {clean_stats['returns_rows']:,} | "
        f"Восстановлено units: {clean_stats['corrupted_units_repaired']:,}"
    )

    print("[2/6] Расчёт ДНК корзины, сезонности, двойников и leak-free SVD...")
    seasonality = compute_winter_seasonality(sales)
    dna = build_outlet_dna(sales, pair_stats, data["outlets"], data["skus"], seasonality)
    print(f"      Зимние коэффициенты: { {k: round(v, 3) for k, v in seasonality.items()} }")

    print("[3/6] Обучение ансамбля прогноза (S1) и OOF-калибровка перекоса выбора...")
    s1 = fit_predict_s1(pair_stats, data["val_pairs"], data["test_pairs"], dna)
    if "val_overall_fold_error" in s1["model_report"]:
        print(
            f"      Val Fold Error: {s1['model_report']['val_overall_fold_error']}x | "
            f"WAPE: {s1['model_report']['val_overall_wape']:.3f}"
        )

    print("[4/6] Построение интерпретируемых категорий (S2) + тест устойчивости...")
    categories, cat_summary, trees = build_categories_s2(s1["grid_pred"], dna, data["val_pairs"])
    s1["model_report"]["category_variants"] = cat_summary.get("category_variants", [])
    stability = evaluate_category_stability(sales, data["outlets"], data["skus"], categories, trees)
    print(
        f"      Устойчивость без последних 30 дней: "
        f"{stability['same_category_share'] * 100:.1f}% (ARI={stability['mean_ari']})"
    )

    print("[5/6] Сборка плана для ТП (S3): current, до 15 new (EV + min_pack), do_not_sell...")
    plan_csv, plan_meta = build_plan_s3(
        s1["grid_pred"], pair_stats, dna, data["val_pairs"], s1["sigma_by_group"]
    )
    print(f"      Строк в плане: {plan_csv['action'].value_counts().to_dict()}")

    print("[6/6] Автопроверка форматов и сохранение файлов...")
    validate_outputs(categories, s1["forecast"], plan_csv, data["test_pairs"], data["val_pairs"], pair_stats)

    categories.to_csv(OUT_SUBMISSION / "categories.csv", index=False)
    s1["forecast"].to_csv(OUT_SUBMISSION / "forecast.csv", index=False)
    plan_csv.to_csv(OUT_SUBMISSION / "plan.csv", index=False)

    export_web_json(
        OUT_WEB, dna, plan_meta, data["reps"], clean_stats,
        seasonality, s1["model_report"], cat_summary, stability,
    )
    build_method(PROJECT_ROOT, DATA, OUT_SUBMISSION, OUT_WEB)
    print(f"Готово за {time.time() - t0:.1f} сек. Файлы сохранены в {OUT_SUBMISSION}/ и {OUT_WEB}")


if __name__ == "__main__":
    main()
