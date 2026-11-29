---
name: customer-clustering
description: "Segments customers with k-means on tabular transaction data: builds one row per customer (Recency, Frequency as distinct orders, Monetary), scales features, chooses k with elbow and silhouette checks, tests seed stability with adjusted Rand index, and profiles clusters against a median split. Not for supervised prediction (use ml-baseline), forecasting (use time-series-forecast) or rule-based RFM segments (use pareto-rfm)."
triggers:
  - customer segmentation
  - cluster customers
  - customer clusters
  - clustering
  - kmeans
  - k-means
  - elbow method
  - silhouette score
---

# Customer clustering with k-means

Make feature construction, scaling, k selection and stability explicit before naming any customer group.

## 1. Build one row per customer first

Transaction files typically have one row per order line. Aggregate to one row per customer ID (`groupby("Customer ID")`) and state the grain before modeling:

- **Recency:** days from the customer's last order date to a fixed reference date (for example the day after the dataset's maximum date; print the reference date).
- **Frequency:** `nunique` of order IDs. Counting rows counts lines and inflates buyers with many items per order; verify the difference on a sample customer.
- **Monetary:** total sales or revenue per customer. Keep profit alongside it for profiling rather than as a clustering input unless explicitly chosen and justified.

Check: row count equals `nunique` of customer IDs in the source file, and summed Monetary and distinct-order totals reconcile with the source table.

## 2. Scale, then choose k

- k-means uses Euclidean distance, so a monetary column in thousands outweighs single-digit order counts. Apply `StandardScaler` to the clustering features (apply `np.log1p` first on heavily right-skewed nonnegative monetary or frequency columns, and state explicitly whether you did). Demonstrate the unscaled effect if scaling is questioned.
- Fit `KMeans(n_clusters=k, n_init=10, random_state=42)` across `k = 2..8`. Print and plot both inertia (elbow) and `silhouette_score`.
- Report both signals: where inertia stops dropping steeply, and which `k` maximizes silhouette. When they disagree, show cluster profiles for each candidate and choose the smallest `k` whose groups are distinct and actionable. Never select `k` from a single metric alone.

## 3. Check stability before naming groups

Refit the chosen `k` across three or more different `random_state` seeds and compare cluster assignments with `adjusted_rand_score` against the reference fit. Cluster IDs are arbitrary and may permute between seeds; group sizes and profiles should hold. If `adjusted_rand_score` is low or profiles drift materially, report the instability and revise `k` or the feature set before interpreting.

## 4. Profile clusters in plain business words

- Print one summary table: per cluster show customer count, median and mean Recency, Frequency, Monetary and any secondary outcome metric (such as total profit), plus an **All customers** row to read every cluster against.
- Describe each group from its table numbers ("recent, frequent, high spend") and tie any proposed action to a measurable outcome.
- Cross-check against a simple rule-based split (for example above/below median sales and profit quadrants) by cross-tabulating clusters against the quadrants and stating where they agree or differ.

## 5. Limits and reproducibility

- Clusters summarize the chosen features, scaling and `k` on this dataset; they do not prove intrinsic customer "types". Different features (discount rate, category mix) produce different segments.
- Quote only printed metrics, cluster sizes and centroids from executed code; never estimate or recall a silhouette score or cluster count.
- Keep personally identifying customer names out of reports; identify examples by ID.
- In notebooks, re-run top to bottom (`uv run jupyter nbconvert --to notebook --execute <notebook.ipynb> --output-dir out`) before quoting final figures.
