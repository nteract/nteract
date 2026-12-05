// The host's view libraries: the bare names a view's modules import from the
// library catalog every build carries (scripts/library-catalog.mjs).
export const viewComponents = {
  "@/components/ui/button": ["Button", "buttonVariants"],
  "@/components/ui/badge": ["Badge", "badgeVariants"],
  "@/components/ui/input": ["Input"],
  "@/components/ui/label": ["Label"],
  "@/components/ui/checkbox": ["Checkbox"],
  "@/components/ui/slider": ["Slider"],
  "@/components/ui/popover": ["Popover", "PopoverTrigger", "PopoverContent", "PopoverAnchor"],
  "@/components/ui/dropdown-menu": [
    "DropdownMenu",
    "DropdownMenuTrigger",
    "DropdownMenuContent",
    "DropdownMenuItem",
    "DropdownMenuCheckboxItem",
    "DropdownMenuRadioItem",
    "DropdownMenuLabel",
    "DropdownMenuSeparator",
    "DropdownMenuShortcut",
    "DropdownMenuGroup",
    "DropdownMenuPortal",
    "DropdownMenuSub",
    "DropdownMenuSubContent",
    "DropdownMenuSubTrigger",
    "DropdownMenuRadioGroup",
  ],
  "@/components/ui/switch": ["Switch"],
  "@/components/ui/tabs": ["Tabs", "TabsList", "TabsTrigger", "TabsContent"],
};

export const standardImports = Object.freeze([
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "d3",
  "plotly.js",
  "@observablehq/plot",
  "@nteract/sift/parquet",
  "pele",
  "katex",
  "semiotic/network",
  "semiotic/xy",
  "semiotic/ordinal",
  "lucide-react",
  ...Object.keys(viewComponents),
]);
/** Built-in Vega-Lite renderer entry carried in the library catalog for
 * vega-lite views inside @nteract/output-frame. */
export const VEGA_CHART_LIBRARY = "@nteract/vega-chart";
export const catalogDigest = /^[a-f0-9]{64}$/;
