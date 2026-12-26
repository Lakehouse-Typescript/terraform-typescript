const invokedName = process.argv[1]?.split(/[\\/]/).pop();
export const cliName = invokedName === 'terraform-ts' || invokedName === 'terraform-typescript'
  ? invokedName
  : 'terraform';
