FROM nginx:alpine
COPY index.html /usr/share/nginx/html/index.html
RUN printf 'server { listen ${PORT}; root /usr/share/nginx/html; location / { try_files $uri /index.html; } }\n' > /etc/nginx/templates/default.conf.template
ENV PORT=10000
