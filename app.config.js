// Everything is in app.json. Only the web folder can be overridden, because GitHub Pages serves
// the site under the repository's name (the deploy workflow sets WEB_BASE_PATH).
module.exports = ({ config }) => ({
  ...config,
  experiments: { ...config.experiments, baseUrl: process.env.WEB_BASE_PATH ?? config.experiments.baseUrl },
});
