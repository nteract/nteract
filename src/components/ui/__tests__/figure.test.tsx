import { fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import {
  Figure,
  FigureControls,
  FigureHeader,
  FigureKey,
  FigureLegend,
  FigureReadout,
} from "../figure";

function Comparison() {
  const [metric, setMetric] = useState("rate");
  return (
    <Figure className="my-4">
      <FigureHeader title="Three trials" meta="89 tasks" />
      <FigureControls
        label="Metric"
        options={[{ value: "rate", label: "Pass rate" }, "Tokens"]}
        value={metric}
        onValueChange={setMetric}
      />
      <FigureLegend>
        <FigureKey mark="dashed">Baseline</FigureKey>
      </FigureLegend>
      <FigureReadout>{metric}</FigureReadout>
    </Figure>
  );
}

describe("Figure", () => {
  it("names the graphic with its header and reserves a quiet readout", () => {
    const { getByRole, getByText } = render(<Comparison />);
    const figure = getByRole("figure");
    expect(figure).toHaveClass("my-4");
    expect(figure.firstElementChild?.tagName).toBe("FIGCAPTION");
    expect(figure.firstElementChild).toHaveTextContent("Three trials");
    expect(getByText("Baseline").firstElementChild).toHaveAttribute("aria-hidden", "true");
    expect(getByRole("status")).toHaveAttribute("aria-live", "off");
  });
  it("selects a metric without clearing it on a second click", () => {
    const { getByRole } = render(<Comparison />);
    expect(getByRole("group", { name: "Metric" })).toBeVisible();
    expect(getByRole("radio", { name: "Pass rate" })).toBeChecked();
    const tokens = getByRole("radio", { name: "Tokens" });
    fireEvent.click(tokens);
    expect(getByRole("status")).toHaveTextContent("Tokens");
    fireEvent.click(tokens);
    expect(tokens).toBeChecked();
    expect(getByRole("status")).toHaveTextContent("Tokens");
  });
});
