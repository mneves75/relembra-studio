import { checkPattern } from "@ui-sdk/core/testing";

globalThis.checkSitePattern = (selector, pattern) =>
  checkPattern(document.querySelector(selector), pattern);
