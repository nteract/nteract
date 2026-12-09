import { describe, expect, it } from "vite-plus/test";
import { hostedNotebookWindowTitle } from "../hosted-notebook-url";

describe("hostedNotebookWindowTitle", () => {
  it("projects notebook id and host without an unsaved marker", () => {
    expect(hostedNotebookWindowTitle("https://notebooks.example.com/n/notebook-123")).toBe(
      "notebook-123 · notebooks.example.com",
    );
  });

  it("falls back for non-room locators", () => {
    expect(hostedNotebookWindowTitle("https://notebooks.example.com/dashboard")).toBe(
      "Cloud Notebook",
    );
  });
});
