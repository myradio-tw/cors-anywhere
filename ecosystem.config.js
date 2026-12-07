module.exports = {
  apps: [{
    name: 'cors-proxy',
    cwd: __dirname,
    script: './server.js',
    interpreter: '/home/hsinhan/.local/node-runtimes/node-v26.14.0-linux-x64/bin/node',
    instances: 1,
    exec_mode: 'fork',
    watch: false,
    max_memory_restart: '150M',
    env: {
      NODE_ENV: 'production',
      LD_LIBRARY_PATH: '/home/hsinhan/.local/node-runtimes/node-v26.14.0-linux-x64/support-libs/usr/lib/x86_64-linux-gnu',
      HOST: '127.0.0.1',
      PORT: 8081,
      CORSANYWHERE_WHITELIST: 'https://myradio-web-staging.bmhiamso1.workers.dev,https://staging.myradio.com.tw,https://myradio.com.tw,https://www.myradio.com.tw',
    },
  }],
};
