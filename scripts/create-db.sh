#!/bin/sh
# The app signs in as an ordinary user: a superuser would skip the rules that keep businesses apart.
set -e
psql -v ON_ERROR_STOP=1 -v pw="$POS_DB_PASSWORD" -U postgres <<'SQL'
CREATE ROLE pos LOGIN PASSWORD :'pw';
CREATE DATABASE pos OWNER pos;
SQL
