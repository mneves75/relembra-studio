import { checkPattern } from "@ui-sdk/core/testing";

globalThis.verifySiteTabs = () => checkPattern(document.querySelector("#workflow-tablist"), "tabs");
