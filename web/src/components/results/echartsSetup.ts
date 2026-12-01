import {
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  type BarSeriesOption,
  type LineSeriesOption,
  type PieSeriesOption,
  type ScatterSeriesOption,
} from "echarts/charts";
import {
  DataZoomInsideComponent,
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
  type DataZoomComponentOption,
  type GridComponentOption,
  type LegendComponentOption,
  type TitleComponentOption,
  type TooltipComponentOption,
} from "echarts/components";
import * as echarts from "echarts/core";
import { CanvasRenderer, SVGRenderer } from "echarts/renderers";

/**
 * Tree-shaken Apache ECharts registration (D-063, M4-03):
 * - Charts: Line (covers timechart/linechart/areachart), Bar (barchart/columnchart), Pie, Scatter
 * - Components: Title, Tooltip, Legend (scroll/plain), Grid, inside DataZoom
 * - Renderers: Canvas (interactive on screen & PNG export) + SVG (off-screen SVG export)
 */
echarts.use([
  LineChart,
  BarChart,
  PieChart,
  ScatterChart,
  TitleComponent,
  TooltipComponent,
  LegendComponent,
  GridComponent,
  DataZoomInsideComponent,
  CanvasRenderer,
  SVGRenderer,
]);

export type DataScriptChartOption = echarts.ComposeOption<
  | LineSeriesOption
  | BarSeriesOption
  | PieSeriesOption
  | ScatterSeriesOption
  | TitleComponentOption
  | TooltipComponentOption
  | LegendComponentOption
  | GridComponentOption
  | DataZoomComponentOption
>;

export type EChartsInstance = echarts.EChartsType;

export { echarts };
