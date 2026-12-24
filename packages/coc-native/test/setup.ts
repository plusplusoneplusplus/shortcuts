// Agent threads and some shells hand Git settings to child processes through
// GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n. One of them,
// safe.bareRepository=explicit, makes `git -C <bare repo>` fail, which the
// fixtures here use. Drop them so these tests do not depend on the launching shell.
for (const name of Object.keys(process.env)) {
    if (name === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) {
        delete process.env[name];
    }
}
