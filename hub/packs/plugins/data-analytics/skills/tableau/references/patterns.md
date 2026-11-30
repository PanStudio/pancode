# Tableau to pandas calculation patterns

Copy-ready recipes for common Tableau Level of Detail and table calculations. Examples assume a transaction table loaded as `orders = pd.read_csv("data/orders.csv", parse_dates=["Order Date", "Ship Date"])`; substitute your file and column names.

## 1. FIXED Level of Detail (LOD)

### First order per customer
Tableau: `{FIXED [Customer ID] : MIN([Order Date])}`
```python
orders["first_order"] = orders.groupby("Customer ID")["Order Date"].transform("min")
```
Filter order rule: in Tableau, a `FIXED` LOD executes *after* Context filters and *before* regular Dimension filters. In pandas, apply Context filters to `orders` before `.transform(...)`, and apply regular filters afterward.

### Order-level total sales on order-line data
Tableau: `{FIXED [Order ID] : SUM([Sales])}`
```python
orders["order_sales"] = orders.groupby("Order ID")["Sales"].transform("sum")
# For a histogram of order values (one row per order, never per order line):
order_values = orders.groupby("Order ID", as_index=False)["Sales"].sum()
```

### Distinct-order Average Order Value (AOV)
Tableau: `SUM([Sales]) / COUNTD([Order ID])`
```python
aov_by_segment = (
    orders.groupby("Segment")
    .agg(sales=("Sales", "sum"), orders=("Order ID", "nunique"))
    .assign(aov=lambda d: d["sales"] / d["orders"])
)
```

## 2. INCLUDE and EXCLUDE LODs

### Average customer total sales inside each Segment (`INCLUDE`)
Tableau: `AVG({INCLUDE [Customer ID] : SUM([Sales])})` with `Segment` on Rows.
```python
cust_sales = orders.groupby(["Segment", "Customer ID"], as_index=False)["Sales"].sum()
avg_cust_sales_by_segment = cust_sales.groupby("Segment")["Sales"].mean()
```

### Share of Category sales inside each Sub-Category (`EXCLUDE`)
Tableau: `SUM([Sales]) / ATTR({EXCLUDE [Sub-Category] : SUM([Sales])})`
```python
sub = orders.groupby(["Category", "Sub-Category"], as_index=False)["Sales"].sum()
sub["category_sales"] = sub.groupby("Category")["Sales"].transform("sum")
sub["share_of_category_pct"] = sub["Sales"] / sub["category_sales"] * 100.0
```

## 3. Running Total and Percent of Total

### Pareto curve (Running Total + Secondary Percent of Total + `INDEX()/SIZE()`)
Tableau: `Customer Name` sorted descending by `SUM(Profit)`, `RUNNING_SUM(SUM([Profit])) / TOTAL(SUM([Profit]))`, and `INDEX() / SIZE()`.
```python
cust = (
    orders.groupby(["Customer ID", "Customer Name"], as_index=False)["Profit"]
    .sum()
    .sort_values(["Profit", "Customer ID"], ascending=[False, True])
    .reset_index(drop=True)
)
cust["customer_share_pct"] = (cust.index + 1) / len(cust) * 100.0
cust["cum_profit_pct"] = cust["Profit"].cumsum() / cust["Profit"].sum() * 100.0
```

## 4. Table Across vs Table Down on a 2D pivot

Given `piv = orders.pivot_table(index="Category", columns="Region", values="Sales", aggfunc="sum", fill_value=0)`:

```python
# Percent of Total — Table (Across): each row sums to 100%
pct_across = piv.div(piv.sum(axis=1), axis=0) * 100.0

# Percent of Total — Table (Down): each column sums to 100%
pct_down = piv.div(piv.sum(axis=0), axis=1) * 100.0

# Percent of Total — Table (Entire): whole table sums to 100%
pct_entire = piv / piv.to_numpy().sum() * 100.0

# Running Total — Table (Across) vs Table (Down)
run_across = piv.cumsum(axis=1)
run_down = piv.cumsum(axis=0)
```

### Cohort retention: `COUNTD([Customer ID]) / LOOKUP(COUNTD([Customer ID]), FIRST())`
```python
# rows = cohort_year, cols = years_since_first (0, 1, 2, 3)
retention_across = cohort_counts.div(cohort_counts.iloc[:, 0], axis=0) * 100.0
```

## 5. Moving Average and Year-over-Year Growth

```python
monthly = orders.set_index("Order Date")["Sales"].resample("MS").sum()

# Tableau default Quick Table Calc Moving Average (previous 11 + current, keeps partial start)
ma12_tableau_default = monthly.rolling(12, min_periods=1).mean()

# Full 12-month window only (Tableau "Null if there are not enough values")
ma12_strict = monthly.rolling(12, min_periods=12).mean()

# Year-over-Year Growth (%) on a complete consecutive monthly index
yoy_pct = monthly.pct_change(periods=12) * 100.0
```

## 6. Outer-merge reconciliation template

```python
merged = pd.merge(
    pandas_df,
    tableau_df,
    on=["Category", "Region"],
    how="outer",
    validate="one_to_one",
    indicator=True,
)
unmatched = merged.loc[merged["_merge"] != "both"]
merged["diff"] = (merged["sales_py"] - merged["sales_tab"]).abs()
assert len(unmatched) == 0, f"Unmatched keys:\n{unmatched}"
assert (merged["diff"] <= 0.01).all(), f"Tolerance exceeded:\n{merged.loc[merged['diff'] > 0.01]}"
```
