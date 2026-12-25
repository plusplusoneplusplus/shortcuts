// A whisper-cli that prints the language and prompt it was given.
const args = process.argv.slice(2);
if (!require('fs').existsSync(args[args.indexOf('-f') + 1])) process.exit(3);
const prompt = args.indexOf('--prompt');
console.log(`[00:00:00.000 --> 00:00:01.000]  cli ${args[args.indexOf('-l') + 1]} ${prompt >= 0 ? args[prompt + 1] : 'none'}`);
