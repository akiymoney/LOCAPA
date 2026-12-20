FROM nginx:alpine
COPY index.html /usr/share/nginx/html/
COPY assets /usr/share/nginx/html/assets
RUN mkdir -p /etc/nginx/templates && printf 'server { listen ${PORT}; root /usr/share/nginx/html; location / { try_files $uri /index.html; } }\n' > /etc/nginx/templates/default.conf.template
ENV PORT=10000
