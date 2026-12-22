const { join } = require('path');

/**
 * No Render, o cache padrão (/opt/render/.cache/puppeteer) não é persistido
 * entre o build e o runtime. Quando RENDER estiver definido, salva o Chrome
 * dentro da pasta do projeto.
 *
 * @type {import("puppeteer").Configuration}
 */
module.exports = process.env.RENDER
  ? {
      cacheDirectory: join(__dirname, '.cache', 'puppeteer'),
    }
  : {};
