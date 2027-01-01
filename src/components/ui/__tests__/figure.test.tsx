import { fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  Figure,
  FigureControls,
  FigureHeader,
  FigureKey,
  FigureLegend,
  FigurePlot,
  FigureReadout,
} from "../figure";

function Comparison({ variant }: { variant?: "underline" | "filled" }) {
  const [metric, setMetric] = useState("rate");
  return (
    <Figure className="my-4">
      <FigureHeader title="Three trials" meta="89 tasks" />
      <FigureControls
        variant={variant}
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
  it.each(["line", "dashed"] as const)(
    "keeps the %s key in the series color despite host border defaults",
    (mark) => {
      const { getByText } = render(
        <FigureKey mark={mark} color="teal">
          Series
        </FigureKey>,
      );
      const swatch = getByText("Series").firstElementChild as HTMLElement;
      expect(swatch.style.borderTopColor.toLowerCase()).toBe("currentcolor");
      expect(swatch.style.color).toBe("teal");
    },
  );
  it.each([undefined, "filled"] as const)(
    "keeps one option selected with variant %s",
    (variant) => {
      const { getByRole } = render(<Comparison variant={variant} />);
      expect(getByRole("group", { name: "Metric" })).toHaveAttribute(
        "data-variant",
        variant ?? "underline",
      );
      expect(getByRole("radio", { name: "Pass rate" })).toBeChecked();
      const tokens = getByRole("radio", { name: "Tokens" });
      fireEvent.click(tokens);
      expect(getByRole("status")).toHaveTextContent("Tokens");
      fireEvent.click(tokens);
      expect(tokens).toBeChecked();
      expect(getByRole("status")).toHaveTextContent("Tokens");
    },
  );
  it("composes arbitrary child controls when options is omitted", () => {
    const { container, getByText } = render(
      <Figure>
        <FigureControls>
          <span>Filter A</span>
          <span>Filter B</span>
        </FigureControls>
      </Figure>,
    );
    const slot = container.querySelector('[data-slot="figure-controls"]');
    expect(slot?.tagName).toBe("DIV");
    expect(getByText("Filter A")).toBeInTheDocument();
    expect(getByText("Filter B")).toBeInTheDocument();
  });
});

it("draws at usable widths, ignores height-only changes and releases old plots", () => {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  try {
    const draw = vi.fn((width: number) =>
      Object.assign(document.createElement("span"), { textContent: String(width) }),
    );
    const { container, rerender, unmount } = render(<FigurePlot draw={draw} />);
    const host = container.firstElementChild as HTMLElement;
    expect(draw).not.toHaveBeenCalled();
    let width = 320;
    Object.defineProperty(host, "clientWidth", { get: () => width });
    resize();
    resize();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(host).toHaveTextContent("320");
    width = 540;
    resize();
    expect(host).toHaveTextContent("540");
    expect(host.children).toHaveLength(1);
    rerender(<FigurePlot draw={() => document.createElement("canvas")} />);
    expect(host.firstElementChild?.tagName).toBe("CANVAS");
    expect(disconnect).toHaveBeenCalledTimes(1);
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(host).toBeEmptyDOMElement();
  } finally {
    vi.unstubAllGlobals();
  }
});
