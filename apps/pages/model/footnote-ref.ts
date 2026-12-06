// Each ID names one root key in the Page, including on pre-footnote Pages.
// Independent first notes never race to initialize a shared map.
import { Elt, Leaf, parse } from "wordgard/doc";

export const NOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const noteKey = (id: string) => "footnote:" + id;
export const FootnoteRef = Leaf.Type.define<string>("PagesFootnoteRef", {
  inline: true,
  selectable: true,
  validate(id) {
    if (!NOTE_ID.test(id)) throw Error("Expected a footnote UUID");
  },
  parseRules: [
    {
      selector: "sup[data-footnote-id]",
      readElement(element) {
        const id = element.getAttribute("data-footnote-id");
        return id && NOTE_ID.test(id) ? id : parse.Reject;
      },
    },
  ],
  shape: {
    structure: (id) =>
      Elt.mk(
        "sup",
        {
          "data-footnote-id": id,
          role: "button",
          tabindex: "0",
          "aria-label": "Read footnote",
          "aria-labelledby": "footnote-label-" + id,
        },
        ["*"],
      ),
  },
});
