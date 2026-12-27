// MELCRABS entry point.
//  - Vercel imports this file and runs the exported Express app as one function.
//  - `npm start` (node server.js) runs it as a normal server on your computer.
require('dotenv').config({ quiet: true });
require('express'); // tells Vercel this is an Express app
const app = require('./server/index.js');

if (require.main === module) app.startLocal();
module.exports = app;
