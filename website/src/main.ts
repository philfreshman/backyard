import { offerFittingDownload } from "./fitting-download.ts";
import { readBrowser, visitorSystem } from "./visitor-system.ts";

offerFittingDownload(document, visitorSystem(await readBrowser(navigator)));
