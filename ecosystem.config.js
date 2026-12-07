module.exports = {
  apps: [{
    name: 'cors-proxy',
    cwd: __dirname,
    script: './server.js',
    instances: 1,
    exec_mode: 'fork',
    watch: false,
    max_memory_restart: '150M',
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: 8081,
      CORSANYWHERE_WHITELIST: 'https://myradio-web-staging.bmhiamso1.workers.dev,https://staging.myradio.com.tw,https://myradio.com.tw',
    },
  }],
};
