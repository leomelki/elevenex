use super::is_label;
use serde::{Deserialize, Serialize};

/// Data the viewer draws itself.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Chart {
    #[serde(rename = "type")]
    pub kind: ChartKind,
    pub labels: Vec<String>,
    pub series: Vec<Series>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChartKind {
    Bar,
    Line,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Series {
    pub label: String,
    /// One for each of the chart's labels.
    pub values: Vec<f64>,
}

/// One value of a chart, as `#point-<series>-<label>` refers to it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Point {
    pub series: String,
    pub label: String,
    pub value: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

impl Chart {
    pub fn is_valid(&self) -> bool {
        (1..=60).contains(&self.labels.len())
            && self.labels.iter().all(|label| is_label(label, 80))
            && (1..=6).contains(&self.series.len())
            && self.unit.as_ref().is_none_or(|unit| is_label(unit, 24))
            && self.series.iter().all(|series| {
                is_label(&series.label, 80)
                    && series.values.len() == self.labels.len()
                    && series.values.iter().all(|value| value.is_finite() && value.abs() <= 1e12)
            })
    }

    pub fn point(&self, part: &str) -> Option<Point> {
        let (series, label) = part.strip_prefix("point-")?.split_once('-')?;
        let (series, at) = (self.series.get(series.parse::<usize>().ok()?)?, label.parse().ok()?);
        Some(Point {
            series: series.label.clone(),
            label: self.labels.get::<usize>(at)?.clone(),
            value: *series.values.get(at)?,
            unit: self.unit.clone(),
        })
    }
}
