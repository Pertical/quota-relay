# Quota Relay

Cuando Claude, Codex, Antigravity u otro agente se detiene por un límite de uso, Quota Relay continúa el mismo agente cuando el límite se reinicia. Funciona nada más instalarlo.

Si tienes otra cuenta o proveedor con cuota disponible, puede mover la tarea allí en lugar de esperar. Cuando la primera cuenta vuelve a tener cuota, el agente original puede revisar el trabajo.

## Qué puedes hacer

- **Dejar tareas largas en marcha.** Lee la hora de reinicio del mensaje del proveedor y pide al agente que continúe cuando haya pasado.
- **Ver lo que está en espera.** La pantalla de Quota Relay muestra cada agente detenido con cuenta atrás y hora de reanudación en escritorio y móvil, con **Reanudar**, **Abrir** y **Cancelar**. Los espacios de trabajo muestran una insignia de estado en la barra lateral y los cambios se reflejan al instante.
- **Cambiar a otra cuenta.** Elige proveedores, modelos y orden, o toca una cuenta disponible desde la propia pantalla de Quota Relay. También puedes usar `/handoff` (o `/handoff provider/model`) en cualquier sesión inactiva o desde el Centro de comandos. Un nuevo agente arranca en el mismo espacio de trabajo con un resumen del objetivo inicial y las últimas instrucciones relevantes.
- **Los nueve idiomas de Paseo.** Etiquetas, ajustes, insignias, errores, detalles del historial y comandos siguen el idioma de Paseo en inglés, chino simplificado, japonés, coreano, español, francés, portugués brasileño, ruso y árabe (con diseño de derecha a izquierda).
- **Volver a la sesión original.** El agente original revisa los cambios y después se archiva el reemplazo.
- **Recuperarse de cortes de red.** Opcionalmente continúa un agente cuyo turno falló por pérdida de conexión.

## Configuración

Reanudar tras un límite no requiere configuración. Todo lo demás está desactivado hasta activarlo en los ajustes del plugin. Requiere Paseo 0.17 o superior.

Para cambiar de cuenta, activa **Cambiar de cuenta en lugar de esperar** y añade las cuentas en el orden deseado. Deben estar configuradas como proveedores en Paseo. Una vez añadidas, también puedes activar o desactivar **Transferencias automáticas** desde la pantalla de Quota Relay. Cambiar consume la cuota de la otra cuenta.

En móvil, Quota Relay aparece en la barra lateral bajo **Plugins**. Paseo te pedirá permitir el código del plugin en cada dispositivo.

## Ajustes

- **Reanudaciones automáticas**: interruptor principal. Activado por defecto.
- **Reanudar también tras un fallo de conexión**: reintenta el mismo agente tras unos 1, 3, 10 y 30 minutos. Nunca cambia de cuenta.
- **Cambiar de cuenta en lugar de esperar** (**Transferencias automáticas** en la pantalla de Quota Relay): mueve la tarea a la siguiente cuenta con cuota.
- **Cuentas**: orden de intento, modelo, nivel de razonamiento y modo del agente. Las cuentas agotadas o por debajo del 5 % se omiten; las que no informan uso se consideran disponibles.
- **Modo del agente** (por cuenta): modo de permisos del nuevo agente, como Bypass o Automático, para que una transferencia siga sin esperar confirmaciones. Si no se elige, usa el modo predeterminado del proveedor.
- **Preferir la cuenta con más cuota restante**: usa los datos de uso de Paseo en lugar del orden de la lista.
- **Máximo de transferencias por tarea**: una por defecto.
- **Volver a la sesión original tras el reinicio**: envía automáticamente una revisión al agente original. También puedes pulsar **Volver** en cualquier tarea transferida.
- **Permitir leer la conversación detenida**, **Incluir el último mensaje del agente detenido** e **Instrucciones extra**: añaden más contexto al resumen.

## Cuándo actúa

- Envía un aviso para continuar en el minuto siguiente al reinicio indicado, con hasta tres intentos por pausa.
- Si la cuota vuelve antes (por ejemplo, un reinicio anticipado), continúa entonces. Lo detecta por los datos de uso de Paseo o cuando otro agente completa un turno en la misma cuenta y modelo. El uso de Antigravity solo se actualiza al pulsar **Actualizar** en Uso.
- Un límite breve sin hora de reinicio espera dos minutos en el mismo agente y nunca cambia de cuenta.
- Ignora errores de facturación, saldo y ventana de contexto.
- Si un límite solo aparece en el texto del propio agente, pide confirmación antes de actuar.
- Ignora agentes auxiliares en segundo plano. Los subagentes se reanudan pero nunca se reemplazan.
- Si todas las cuentas están agotadas o faltan menos de 15 minutos para el reinicio, espera.

## Qué lee y envía

- No lee credenciales, no hace peticiones de red ni ejecuta procesos externos. Usa únicamente el historial y los datos de uso que ya tiene Paseo.
- El resumen de transferencia se envía al proveedor elegido con el ID de Paseo del agente detenido, tus solicitudes recientes, tus respuestas a sus preguntas (con la última frase de cada pregunta), la carpeta y las rutas de archivos editados. Los patrones de claves y tokens en tus textos se ocultan.
- La salida del agente detenido no se envía salvo que actives uno de los dos ajustes correspondientes. Si activas **Permitir leer la conversación detenida**, se pide leerla completa sin ocultación.
- El resumen de regreso se envía al proveedor original con el proveedor e ID del reemplazo, la carpeta y los archivos editados, además del último mensaje o acceso a la conversación si esos ajustes están activos.
- La programación, los reinicios, las transferencias (hasta dos semanas) y el historial de 24 horas se guardan en el daemon legibles solo por tu usuario. Las solicitudes ocultadas también se guardan en los metadatos de Paseo del nuevo agente para transferencias posteriores.

## Límites

- La cuota no se puede comprobar por adelantado, así que una reanudación puede adelantarse y consumir un intento.
- La transferencia inicia un agente nuevo desde un resumen, no la sesión completa, por lo que puede repetir algo de trabajo y usa el modo elegido para esa cuenta o el modo de permisos predeterminado del nuevo proveedor.
- Tras reiniciar el daemon, las reanudaciones pendientes comienzan en cuanto una app de Paseo se conecta.
- Cubre únicamente el daemon donde está instalado. Instálalo en cada host que quieras cubrir; la pantalla mostrará un selector de host.
