import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { NoteBody } from "./LocationList";

const source = "**E1:** Accessories\n**E2**: Headphones\nE3: Tablets\n\n**E12/E13:** Games\nE19: Controllers";

test("location previews show every bin by default and surface later search matches", () => {
  const preview = renderToStaticMarkup(<NoteBody source={source} query="" />);
  expect(preview).not.toContain("Show all");
  expect(preview).toContain("Tablets");
  expect(preview).toContain("Games");
  expect(preview).toContain("Controllers");
  const result = renderToStaticMarkup(<NoteBody source={source} query="location GAMES" />);
  expect(result).toContain("<dt>E12</dt><dd>Games</dd>");
  expect(result).toContain("<dt>E13</dt><dd>Games</dd>");
  expect(result).not.toContain("Copy");
  const bin = renderToStaticMarkup(<NoteBody source={source} query="E13" />);
  expect(bin).toContain("Games");
  expect(bin).not.toContain("E12");
  expect(result).not.toContain("Tablets");
  const full = renderToStaticMarkup(<NoteBody source={source} />);
  expect(full).toContain("Controllers");
  expect(full).not.toContain("Show all");
});

test("a mixed note retains all Markdown and never hides an unmatched line", () => {
  const html = renderToStaticMarkup(<NoteBody source={source + "\n**Ask a manager**"} query="" />);
  expect(html).toContain("<strong><span>Ask a manager</span></strong>");
  expect(html).toContain("Controllers");
  expect(html).not.toContain("<dl>");
});

test("an exact bin search distinguishes E1 from E12 and E19", () => {
  const html = renderToStaticMarkup(<NoteBody source={source} query="e1" />);
  expect(html).toContain("Accessories");
  expect(html).not.toContain("Games");
  expect(html).not.toContain("Controllers");
});
