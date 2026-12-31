import lodash from 'lodash';

export default function Table({ headings, children, className = '' }) {
  return (
    <div class="table-responsive mw-100">
      <table class={`table table-striped align-middle ${className}`}>
        <thead>
          <tr>
            {lodash.map(headings, (heading) => (
              <th scope="col" key={heading}>
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
