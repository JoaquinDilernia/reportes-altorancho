-- Por qué falló la última publicación de la pieza: se muestra en la pieza hasta que se vuelva a intentar
ALTER TABLE ad_creatives ADD COLUMN publish_error text;
