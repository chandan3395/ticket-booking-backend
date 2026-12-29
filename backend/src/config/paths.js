const path = require("node:path");

const backendRoot = path.resolve(__dirname, "../..");
const projectRoot = path.dirname(backendRoot);

module.exports = { backendRoot, projectRoot };
