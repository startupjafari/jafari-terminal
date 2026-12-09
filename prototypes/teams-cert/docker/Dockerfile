# Disposable OpenSSH target trusting a team CA. Test fixture only: the
# container binds to 127.0.0.1 and is removed after each run.
FROM alpine:3.20
RUN apk add --no-cache openssh-server \
 && adduser -D -s /bin/sh deploy && adduser -D -s /bin/sh intern \
 && sed -i -e 's/^deploy:!/deploy:*/' -e 's/^intern:!/intern:*/' /etc/shadow \
 && mkdir -p /etc/ssh/jafari-team/principals
COPY sshd_config /etc/ssh/sshd_config
EXPOSE 22
CMD ["sh", "-c", "ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key && exec /usr/sbin/sshd -D -e"]
