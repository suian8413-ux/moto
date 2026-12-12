import "./config.js";
import { deepSeekSearch } from "./search/deepseek-search.js";

const query = process.env.MOTE_SEARCH_SMOKE_QUERY ?? "DeepSeek Search API 官方文档";
const results = await deepSeekSearch({ query, count: 2, needContent: false });
console.info(`DeepSeek Search smoke passed: ${results.length} result(s) for the configured query.`);
for (const [index, result] of results.entries()) {
  console.info(`${index + 1}. ${result.title} — ${new URL(result.url).hostname}`);
}
if (results.length === 0)
  console.info("No results returned; official billing docs state empty results are not billed.");
