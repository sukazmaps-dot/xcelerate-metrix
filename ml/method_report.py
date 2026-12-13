"""Сравнение со starter.ipynb и генерация method.md без изменения CSV ответа.
Запуск: python ml/method_report.py. Повторяется автоматически в ml/run.py.
"""
from pathlib import Path
import json
import numpy as np
import pandas as pd


def metric(y, p):
    y, p = np.asarray(y, float), np.maximum(np.asarray(p, float), 0)
    if not len(y):
        return {"n_pairs": 0, "fold_error": None, "wape": None}
    return {"n_pairs": len(y), "fold_error": round(float(np.exp(np.mean(np.abs(np.log1p(y)-np.log1p(p))))),4),
            "wape": round(float(np.abs(y-p).sum()/y.sum()),4) if y.sum() else None}


def baseline(data, short_ids):
    """Точное правило из ячеек 7, 9, 11, 13 starter.ipynb (без внешних данных)."""
    ship=pd.read_csv(data/'shipments.csv').drop_duplicates(['doc_id','sku_id','units','doc_type'])
    outlets=pd.read_csv(data/'outlets.csv'); skus=pd.read_csv(data/'skus.csv'); val=pd.read_csv(data/'val_pairs.csv')
    grp='group' if 'group' in skus else 'sku_group'
    sales=ship[(ship.doc_type=='отгрузка') & (ship.units>0)]
    g=sales.groupby(['outlet_id','sku_id'])
    st=pd.DataFrame({'first':g.date.min(),'n_ship':g.size()})
    st['units']=ship.groupby(['outlet_id','sku_id']).units.sum().reindex(st.index).clip(lower=0)
    first=pd.to_datetime(st['first']); end=pd.Timestamp('2026-11-29')
    months=(end.year-first.dt.year)*12+end.month-first.dt.month+1
    st['q']=st.units/months.clip(lower=1)
    stocked=st.reset_index().query('n_ship >= 2').merge(outlets[['outlet_id','type','is_key_account']],on='outlet_id')
    stocked['category']=np.where(stocked.is_key_account==1,'KA',stocked.type)
    rates=stocked.groupby(['sku_id','category']).q.median().rename('rate').reset_index()
    med=stocked.groupby('sku_id').q.median().rename('sku_median').reset_index()
    v=val.merge(outlets[['outlet_id','type','is_key_account']],on='outlet_id').merge(skus[['sku_id',grp]],on='sku_id').rename(columns={grp:'sku_group'})
    v['category']=np.where(v.is_key_account==1,'KA',v.type)
    v=v.merge(rates,on=['sku_id','category'],how='left').merge(med,on='sku_id',how='left')
    v['pred']=v.rate.fillna(v.sku_median).fillna(0)
    v['history']=np.where(v.outlet_id.isin(short_ids),'short','other')
    def grouped(key):
        return [{key:str(k),**metric(d.units_per_month,d.pred)} for k,d in v.groupby(key)]
    out={'overall':metric(v.units_per_month,v.pred),'by_group':grouped('sku_group'),'by_type':grouped('category'),'by_history':grouped('history'),
         'stocked_median_units':round(float(stocked.q.median()),2),'val_median_units':round(float(v.units_per_month.median()),2)}
    # Историческая проверка стоп-листа: флаг на T, повторная отгрузка в следующие 60 дней.
    sales=sales[['outlet_id','sku_id','date']].drop_duplicates().copy();sales['date']=pd.to_datetime(sales.date)
    cutoff=sales.date.max()-pd.Timedelta(days=60)
    before=sales[sales.date<=cutoff].sort_values(['outlet_id','sku_id','date']).copy()
    keys=['outlet_id','sku_id'];before['gap']=before.groupby(keys).date.diff().dt.days
    p=before.groupby(keys).agg(n=('date','size'),last=('date','max'),gap=('gap','median'))
    age=(cutoff-p['last']).dt.days
    flagged=p[((p.n==1)&(age>60))|((p.n>=2)&(age>np.maximum(45,2.5*p.gap.fillna(30))))]
    future=sales[sales.date>cutoff].groupby(keys).size().index
    resumed=int(flagged.index.isin(future).sum())
    out['stop_backtest']={'cutoff':str(cutoff.date()),'flagged':len(flagged),'resumed':resumed,'resumed_share':round(resumed/len(flagged),4) if len(flagged) else None}
    return out


def build_method(root: Path, data: Path|None=None, submission: Path|None=None, web: Path|None=None):
    data=data or root/'data'; submission=submission or root/'submission';web=web or root/'ml'/'export_web.json'
    payload=json.loads(web.read_text(encoding='utf-8')); r=payload['model_report']; clean=payload['clean_stats']
    short={x['outlet_id'] for x in payload['outlets_enrichment'] if x['calibration_weight']<.6}
    b=baseline(data,short);r['baseline']=b
    web.write_text(json.dumps(payload,ensure_ascii=False,indent=2),encoding='utf-8')
    (root/'ml'/'baseline_report.json').write_text(json.dumps(b,ensure_ascii=False,indent=2),encoding='utf-8')
    cats=pd.read_csv(submission/'categories.csv'); skus=pd.read_csv(data/'skus.csv'); chosen=str(skus.iloc[0].sku_id); sku_name=str(skus.iloc[0]['name'])
    examples=cats[cats.sku_id==chosen].groupby('category').outlet_id.first().to_dict()
    names={'Нет профильной полки':'минимальный прогноз','Базовый спрос':'умеренно-низкий прогноз','Уверенный спрос':'умеренно-высокий прогноз','Топ-потенциал':'высокий прогноз','KA':'сеть, отдельный класс'}
    ex='; '.join(f'{k} — {names.get(k,"лист дерева")} ({examples[k]})' for k in names if k in examples)
    m=lambda v: 'н/д' if v is None else f'{v:.3f}×'
    wp=lambda v: 'н/д' if v is None else f'{100*v:.1f}%'
    overall=b['overall']; by_group={x['sku_group']:x for x in b['by_group']}; model_groups={x['sku_group']:x for x in r.get('val_by_group',[])}
    group_line='; '.join(f'{k}: {m(by_group[k]["fold_error"])} → {m(model_groups.get(k,{}).get("fold_error"))}' for k in by_group)
    def breakdown(base_key, model_key, key):
        models={x[key]:x for x in r.get(model_key,[])}
        return '; '.join(f'{x[key]}: {m(x["fold_error"])} → {m(models.get(x[key],{}).get("fold_error"))}' for x in b[base_key])
    variants=r.get('category_variants',[])
    var_line='; '.join(f'{x["non_ka_categories"]}+KA: {m(x["fold_error"])}' for x in variants) if variants else 'сравнение 3/4/5 обычных категорий не сохранено в исходном отчёте; рассчитывается при новом обучении; скрытый ответ недоступен'
    bias=r.get('bias_before_fold_error'); bias_text=f'{m(bias)} → {m(r.get("val_overall_fold_error"))}' if bias is not None else 'метрика до поправки не сохранена в исходном отчёте'
    top='; '.join(f'{x["outlet_id"]}/{x["sku_id"]}: {x["predicted_units"]} → {x["actual_units"]} шт' for x in r.get('top3_errors',[]))
    s=b['stop_backtest']; stability=r.get('category_stability_minus_30d',{})
    text=f'''# Метод решения XCELERATE × metrix

1. **Метод.** {r.get('engine','Ансамбль регрессий')}: прогноз ln(1+шт/мес), ансамбль на истории отгрузок, GroupKFold по точкам, калибровка на val; доля GBM {r.get('ensemble_weight_gbm','н/д')}. Категории — дерево по SKU, рекомендации — по ожидаемой выгоде с риском min_pack. Отгрузки не равны продажам с полки.
2. **Данные.** {clean['raw_rows']:,} строк, {clean['duplicates_removed']:,} дублей удалено, {clean['returns_rows']:,} строк возвратов учтено, {clean['corrupted_units_repaired']:,} сбойных количеств восстановлено по сумме и цене. Признаки: тип/район/площадь/кассы/KA, ритм заказов, зимняя сезонность, корзина, двойники, SVD с исключением целевой ячейки.
3. **Категории.** Четыре обычных листа дерева (доля группы, лог оборота, код типа) + KA. Пример {chosen}, {sku_name}: {ex}. Названия отражают ранжирование прогноза, а не наличие полки. Проверка вариантов на val (прокси, не скрытая метрика): {var_line}. Без последних 30 дней совпадение {wp(stability.get('same_category_share'))}, ARI {stability.get('mean_ari','н/д')}.
4. **Ошибка val (2000 пар).** База из starter → модель: {m(overall['fold_error'])} → {m(r.get('val_overall_fold_error'))}; WAPE {wp(overall['wape'])} → {wp(r.get('val_overall_wape'))}. По товарам: {group_line}. По типам (база → модель): {breakdown('by_type','val_by_type','category')}. По истории: {breakdown('by_history','val_by_history','history')}. «н/д» означает отсутствие измерения, а не ноль. Вес ансамбля подобран на val, поэтому оценка не полностью независима.
5. **Перекос выбора.** Медиана месячного темпа у стоящих пар (≥2 отгрузок) {b['stocked_median_units']} шт, у новых val {b['val_median_units']} шт; это описательное сравнение неодинаковых выборок. Поправки медиан остатков в log по типу/KA и группе, OOF-калибровка; до → после: {bias_text}.
6. **Новые точки.** Профиль корзины сглаживается по двойникам с весом n/(n+6), без заказов — средняя корзина типа; short = вес <0,6, прочие other. Используем признаки точки и товара даже при короткой истории.
7. **Не продавать.** Одна отгрузка без повтора >60 дней либо пауза >max(45 дней, 2,5×медианный интервал). Для новых пар отбор EV>0 и шанс min_pack≥35%; отдельный стоп-лист отсутствующих пар не сформирован. Историческая проверка на необработанных положительных отгрузках до {s['cutoff']}: {s['flagged']} флагов, у {s['resumed']} ({wp(s['resumed_share'])}) был повтор в следующие 60 дней; это риск ложного стопа, не проверка продаж с полки. Стоп-лист — повод для проверки ТП.
8. **Промахи.** Прогноз → факт: {top}. Все — корма; возможная причина — неоднородный локальный спрос, но реальный мотив в синтетических данных неизвестен. Не выдаём гипотезу за факт.
9. **Простое против сложного.** База — медиана SKU по типу точки/KA с запасной медианой SKU. Ансамбль уменьшил сохранённую ошибку; ценность на скрытых парах и фактический эффект рекомендаций пока неизвестны.
10. **Ежемесячное применение.** Обновить историю, пересчитать категории и прогноз, выбрать не более 15 новых постановок на ТП по EV = p×выручка − (1−p)×1,5×стоимость min_pack; проверить стопы и короткую историю. Супервайзер сравнивает команды и отметки, не трактуя прогноз как факт. Seed=42. Запуск: `python ml/run.py`, проверка `python ml/verify.py`.
'''
    (submission/'method.md').write_text(text,encoding='utf-8')
    print(f'Готово: baseline {overall["fold_error"]}×, method.md; CSV ответа не изменены.')

if __name__=='__main__':
    build_method(Path(__file__).resolve().parent.parent)
